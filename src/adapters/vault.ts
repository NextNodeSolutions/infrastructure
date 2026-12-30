import { decoder } from '../domain/decode.ts'
import { ENVIRONMENT_SPECS, PRODUCTION } from '../domain/environment.ts'
import {
	APP_VAULT_AUDIENCE,
	APP_VAULT_VARIABLES,
	decodeVaultConfig,
	HETZNER_SECRETS,
	isExternalOwner,
	PLATFORM_SECRETS,
	refuseUntrustedTailnetHost,
	releaseCredentialMode,
	VAULT_VARIABLES,
} from '../domain/platform.ts'

import { brokerAppSecrets } from './app-vault-broker.ts'
import { takeOptionalVariable } from './environment.ts'
import { takeDirectCredentials } from './github-release-secrets.ts'
import { maskSecret } from './github.ts'
import { fieldsOf, isSuccess, messageOf, send } from './http.ts'
import { identityToken } from './run-identity.ts'
import { readTailnetStatus } from './tailscale.ts'
import { until } from './wait.ts'

import type { DeployEnvironment } from '../domain/environment.ts'
import type {
	CloudflareCredentials,
	HetznerCredentials,
	PlatformCredentials,
	RawVaultConfig,
	VaultConfig,
} from '../domain/platform.ts'
import type { ReleaseCredentials } from './github-release-secrets.ts'
import type { Reply } from './http.ts'
import type { RunIdentity } from './run-identity.ts'

const decode = decoder(message => new Error(`The vault: ${message}`))
// A newly connected Tailscale node can take a few seconds to become visible to peers.
const REACH_PATIENCE = { everyMs: 2000, forMs: 60_000 }

function takeVaultConfig(): RawVaultConfig {
	const url = takeOptionalVariable(VAULT_VARIABLES.url)
	if (url) maskSecret(url)
	return {
		url,
		identity: takeOptionalVariable(VAULT_VARIABLES.identity),
		project: takeOptionalVariable(VAULT_VARIABLES.project),
	}
}

async function sendLogin(
	vault: VaultConfig,
	runIdentityToken: string,
): Promise<Reply> {
	let lastFailure: unknown
	const answered = await until(async () => {
		try {
			const reply = await send({
				method: 'POST',
				url: `${vault.api}/v1/auth/oidc-auth/login`,
				headers: {},
				body: { identityId: vault.identity, jwt: runIdentityToken },
			})
			return { reply }
		} catch (failure: unknown) {
			lastFailure = failure
			return undefined
		}
	}, REACH_PATIENCE)
	if (answered) return answered.reply
	const reason =
		lastFailure instanceof Error
			? lastFailure.message
			: 'the vault did not answer'
	throw new Error(
		`The vault could not be reached over the tailnet: ${reason}`,
		{ cause: lastFailure },
	)
}

// The vault admits only the trusted Deploy workflow through GitHub OIDC claims.
async function login(
	vault: VaultConfig,
	runIdentityToken: string,
): Promise<string> {
	const reply = await sendLogin(vault, runIdentityToken)
	if (!isSuccess(reply)) {
		throw new Error(
			`The vault admitted no login from this run (HTTP ${reply.status}): ${messageOf(reply)}. Check the repository, workflow, branch, environment and event admission`,
		)
	}
	const token = decode.string(fieldsOf(reply, 'The vault'), 'accessToken')
	maskSecret(token)
	return token
}

async function readSecret(
	vault: VaultConfig,
	token: string,
	name: string,
): Promise<string> {
	const query = new URLSearchParams({
		projectId: vault.project,
		environment: vault.environment,
		secretPath: '/',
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
	const secretValue = decode.string(secret, 'secretValue')
	if (secretValue) maskSecret(secretValue)
	return secretValue
}

async function openVault(
	identity: RunIdentity,
	raw: RawVaultConfig,
	options?: { readonly audience?: string; readonly environment?: string },
): Promise<{ readonly vault: VaultConfig; readonly token: string }> {
	const config = decodeVaultConfig(raw)
	const vault = {
		...config,
		audience: options?.audience ?? config.audience,
		environment: options?.environment ?? config.environment,
	}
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
	const { vault, token } = await openVault(identity, raw)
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
	return platformSecrets(await openVault(identity, raw))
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
	const session = await openVault(identity, raw)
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

type RawAppVault = {
	readonly [Key in keyof typeof APP_VAULT_VARIABLES]: string | undefined
}

function takeAppVaultConfig(): RawAppVault {
	return {
		project: takeOptionalVariable(APP_VAULT_VARIABLES.project),
		identity: takeOptionalVariable(APP_VAULT_VARIABLES.identity),
	}
}

type AppSecretVault = {
	readonly owner: string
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
	const { owner, identity, vault: platform, appVault } = source
	if (!isExternalOwner(owner))
		return brokerAppSecrets({ identity, platform }, names, environment)
	const { project, identity: appIdentity } = appVault
	if (!project || !appIdentity)
		throw new Error(
			`Application runtime secrets need ${APP_VAULT_VARIABLES.project} and ${APP_VAULT_VARIABLES.identity} set to the repository vault and its identity`,
		)
	if (project === platform.project || appIdentity === platform.identity)
		throw new Error(
			'Application runtime secrets require a separate repository vault and OIDC identity',
		)
	const { vault, token } = await openVault(
		identity,
		{ ...platform, project, identity: appIdentity },
		{
			audience: APP_VAULT_AUDIENCE,
			environment: ENVIRONMENT_SPECS[environment].vaultEnvironment,
		},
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
			appSecrets(
				{ owner, identity, vault, appVault },
				names,
				environment,
			),
	}
}
