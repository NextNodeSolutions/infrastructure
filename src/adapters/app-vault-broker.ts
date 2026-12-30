import { decodeAppVaultBrokerSecrets } from '../domain/app-vault.ts'
import { ENVIRONMENT_SPECS, PRODUCTION } from '../domain/environment.ts'
import {
	APP_VAULT_BROKER,
	appVaultBrokerEndpoint,
	decodeVaultConfig,
	refuseUntrustedTailnetHost,
} from '../domain/platform.ts'

import { maskSecret } from './github.ts'
import {
	fieldsOf,
	isSuccess,
	messageOf,
	refusalFieldsOf,
	send,
} from './http.ts'
import { identityToken } from './run-identity.ts'
import { readTailnetStatus } from './tailscale.ts'
import { until } from './wait.ts'

import type { Fields } from '../domain/decode.ts'
import type { DeployEnvironment } from '../domain/environment.ts'
import type { RawVaultConfig } from '../domain/platform.ts'
import type { Reply } from './http.ts'
import type { RunIdentity } from './run-identity.ts'

const SERVICE = 'The application vault broker'
// A newly connected Tailscale node can take a few seconds to become visible to peers.
const REACH_PATIENCE = { everyMs: 2000, forMs: 60_000 }

export type BrokerSource = {
	readonly identity: RunIdentity
	readonly platform: RawVaultConfig
}

type BrokerRequestBody = {
	readonly environment: string
	readonly names: readonly string[]
}

async function sendBrokerRequest(
	url: string,
	runIdentityToken: string,
	body: BrokerRequestBody,
): Promise<Reply> {
	let lastFailure: unknown
	const answered = await until(async () => {
		try {
			const reply = await send({
				method: 'POST',
				url,
				headers: { authorization: `Bearer ${runIdentityToken}` },
				body,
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
			: 'the application vault broker did not answer'
	throw new Error(
		`${SERVICE} could not be reached over the tailnet: ${reason}`,
		{ cause: lastFailure },
	)
}

function brokerRefusalMessage(reply: Reply): string {
	const message = messageOf(reply)
	if (message) return message
	const error = refusalFieldsOf(reply)?.error
	return typeof error === 'string' ? error : ''
}

// Mask every returned string before decoding so a validation error never leaves
// a sibling secret value unmasked in runner logs.
function maskBrokerSecrets(fields: Fields): void {
	const raw = fields.secrets
	if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return
	const entries: Fields = { ...raw }
	for (const secret of Object.values(entries)) {
		if (typeof secret === 'string' && secret) maskSecret(secret)
	}
}

// Resolves declared application secrets for organization repositories through the
// pinned private App-Vault Broker using a scoped GitHub OIDC identity token.
export async function brokerAppSecrets(
	source: BrokerSource,
	names: readonly string[],
	environment: DeployEnvironment = PRODUCTION,
): Promise<Readonly<Record<string, string>>> {
	if (!names.length) return {}
	const requested = [...new Set(names)]
	const platformVault = decodeVaultConfig(source.platform)
	maskSecret(platformVault.hostname)
	maskSecret(platformVault.api)
	const status = await readTailnetStatus()
	refuseUntrustedTailnetHost(platformVault.hostname, status)
	const endpoint = appVaultBrokerEndpoint(status)
	maskSecret(endpoint.hostname)
	maskSecret(endpoint.url)
	const jwt = await identityToken(source.identity, APP_VAULT_BROKER.audience)
	const { vaultEnvironment } = ENVIRONMENT_SPECS[environment]
	const reply = await sendBrokerRequest(endpoint.url, jwt, {
		environment: vaultEnvironment,
		names: requested,
	})
	if (!isSuccess(reply)) {
		const detail = brokerRefusalMessage(reply)
		const reason = detail ? `: ${detail}` : ''
		throw new Error(
			`${SERVICE} refused to supply secrets (HTTP ${reply.status})${reason}. Organization application vaults are bound by GitHub repository ID through the App-Vault Broker; ensure the repository vault is provisioned with pot-vault-ensure and contains the requested secrets for ${vaultEnvironment}`,
		)
	}
	const fields = fieldsOf(reply, SERVICE)
	maskBrokerSecrets(fields)
	return decodeAppVaultBrokerSecrets(fields, requested)
}
