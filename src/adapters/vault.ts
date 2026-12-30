import { decodeAppVaultConfig } from '../domain/app-vault.ts'
import { decoder } from '../domain/decode.ts'
import { ENVIRONMENT_SPECS, PRODUCTION } from '../domain/environment.ts'
import {
	APP_VAULT_VARIABLES,
	decodeVaultConfig,
	HETZNER_SECRETS,
	PLATFORM_SECRETS,
	refuseUntrustedTailnetHost,
	releaseCredentialMode,
	VAULT_VARIABLES,
} from '../domain/platform.ts'
import { decodeVaultSecret, SHARED_SECRET } from '../domain/vault-secret.ts'

import { takeOptionalVariable } from './environment.ts'
import { takeDirectCredentials } from './github-release-secrets.ts'
import { maskSecret } from './github.ts'
import { fieldsOf, isSuccess, messageOf, send } from './http.ts'
import { identityToken } from './run-identity.ts'
import { readTailnetStatus, sendOverTailnet } from './tailscale.ts'

import type { RawAppVault } from '../domain/app-vault.ts'
import type { DeployEnvironment } from '../domain/environment.ts'
import type {
	CloudflareCredentials,
	HetznerCredentials,
	PlatformCredentials,
	RawVaultConfig,
	VaultConfig,
} from '../domain/platform.ts'
import type { ReleaseCredentials } from './github-release-secrets.ts'
import type { RunIdentity } from './run-identity.ts'

const decode = decoder(message => new Error(`The vault: ${message}`))

function takeVaultConfig(): RawVaultConfig {
	const url = takeOptionalVariable(VAULT_VARIABLES.url)
	if (url) maskSecret(url)
	return {
		url,
		identity: takeOptionalVariable(VAULT_VARIABLES.identity),
		project: takeOptionalVariable(VAULT_VARIABLES.project),
	}
}

// The vault admits only the trusted Deploy workflow through GitHub OIDC claims.
async function login(
	vault: VaultConfig,
	runIdentityToken: string,
): Promise<string> {
	const reply = await sendOverTailnet(
		{
			method: 'POST',
			url: `${vault.api}/v1/auth/oidc-auth/login`,
			headers: {},
			body: { identityId: vault.identity, jwt: runIdentityToken },
		},
		'The vault',
	)
	if (!isSuccess(reply)) {
		throw new Error(
			`The vault admitted no login from this run (HTTP ${reply.status}): ${messageOf(reply)}. Check the repository, workflow, branch, environment and event admission`,
		)
	}
	const token = decode.string(fieldsOf(reply, 'The vault'), 'accessToken')
	maskSecret(token)
	return token
}

// Reads the literal stored value: expanding a reference or following an import would let
// a vault deliver a secret of another environment.
async function readSecret(
	vault: VaultConfig,
	token: string,
	name: string,
): Promise<string> {
	const query = new URLSearchParams({
		projectId: vault.project,
		environment: vault.environment,
		secretPath: '/',
		type: SHARED_SECRET,
		viewSecretValue: 'true',
		expandSecretReferences: 'false',
		includeImports: 'false',
	})
	const reply = await send({
		method: 'GET',
		url: `${vault.api}/v4/secrets/${encodeURIComponent(name)}?${query.toString()}`,
		headers: { authorization: `Bearer ${token}` },
	})
	if (!isSuccess(reply)) {
		throw new Error(
			`The vault refused to read ${name} (HTTP ${reply.status}): ${messageOf(reply)}`,
		)
	}
	const secret = decode.record(fieldsOf(reply, 'The vault').secret, name)
	const { secretValue } = secret
	if (typeof secretValue === 'string') maskSecret(secretValue)
	return decodeVaultSecret(secret, {
		name,
		environment: vault.environment,
		project: vault.project,
	})
}

async function openVault(
	identity: RunIdentity,
	vault: VaultConfig,
): Promise<{ readonly vault: VaultConfig; readonly token: string }> {
	maskSecret(vault.hostname)
	maskSecret(vault.api)
	refuseUntrustedTailnetHost(vault.hostname, await readTailnetStatus())
	const token = await login(
		vault,
		await identityToken(identity, vault.audience),
	)
	return { vault, token }
}

async function cloudflareCredentials(
	identity: RunIdentity,
	raw: RawVaultConfig,
): Promise<CloudflareCredentials> {
	const { vault, token } = await openVault(identity, decodeVaultConfig(raw))
	const [cloudflareToken, cloudflareAccount] = await Promise.all([
		readSecret(vault, token, PLATFORM_SECRETS.cloudflareToken),
		readSecret(vault, token, PLATFORM_SECRETS.cloudflareAccount),
	])
	return { cloudflareToken, cloudflareAccount }
}

async function provisioningCredentials(
	identity: RunIdentity,
	raw: RawVaultConfig,
): Promise<PlatformCredentials> {
	return platformSecrets(await openVault(identity, decodeVaultConfig(raw)))
}

async function platformSecrets({
	vault,
	token,
}: Awaited<ReturnType<typeof openVault>>): Promise<PlatformCredentials> {
	const [cloudflareToken, cloudflareAccount, statePassphrase] =
		await Promise.all([
			readSecret(vault, token, PLATFORM_SECRETS.cloudflareToken),
			readSecret(vault, token, PLATFORM_SECRETS.cloudflareAccount),
			readSecret(vault, token, PLATFORM_SECRETS.statePassphrase),
		])
	return { cloudflareToken, cloudflareAccount, statePassphrase }
}

async function hetznerCredentials(
	identity: RunIdentity,
	raw: RawVaultConfig,
): Promise<HetznerCredentials> {
	const session = await openVault(identity, decodeVaultConfig(raw))
	const { vault, token } = session
	const [platform, hetznerToken, tailscaleId, tailscaleSecret] =
		await Promise.all([
			platformSecrets(session),
			readSecret(vault, token, HETZNER_SECRETS.hetznerToken),
			readSecret(vault, token, HETZNER_SECRETS.tailscaleId),
			readSecret(vault, token, HETZNER_SECRETS.tailscaleSecret),
		])
	return { ...platform, hetznerToken, tailscaleId, tailscaleSecret }
}

function takeAppVaultConfig(): RawAppVault {
	return {
		project: takeOptionalVariable(APP_VAULT_VARIABLES.project),
		identity: takeOptionalVariable(APP_VAULT_VARIABLES.identity),
	}
}

type AppSecretVault = {
	readonly identity: RunIdentity
	readonly vault: RawVaultConfig
	readonly appVault: RawAppVault
}

async function appSecrets(
	source: AppSecretVault,
	names: readonly string[],
	environment: DeployEnvironment = PRODUCTION,
): Promise<Readonly<Record<string, string>>> {
	if (!names.length) return {}
	const { vault, token } = await openVault(
		source.identity,
		decodeAppVaultConfig(
			source.vault,
			source.appVault,
			ENVIRONMENT_SPECS[environment].vaultEnvironment,
		),
	)
	return Object.fromEntries(
		await Promise.all(
			[...new Set(names)].map(async name => {
				const secret = await readSecret(vault, token, name)
				return [name, secret]
			}),
		),
	)
}

// Read and remove credentials before Release can start a child process.
export function takeReleaseCredentials(
	owner: string,
	identity: RunIdentity,
	isProviderRelease: boolean,
): ReleaseCredentials {
	const vault = takeVaultConfig()
	const appVault = takeAppVaultConfig()
	const github = takeDirectCredentials()
	if (
		isProviderRelease &&
		releaseCredentialMode(owner, Boolean(vault.url)) === 'github'
	)
		return github
	return {
		cloudflare: () => cloudflareCredentials(identity, vault),
		provisioning: () => provisioningCredentials(identity, vault),
		hetzner: () => hetznerCredentials(identity, vault),
		application: (names, environment) =>
			appSecrets({ identity, vault, appVault }, names, environment),
	}
}
