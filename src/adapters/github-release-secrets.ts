import { decoder } from '../domain/decode.ts'
import {
	APP_SECRETS_VARIABLE,
	DIRECT_RELEASE_SECRETS,
	HETZNER_SECRETS,
	PLATFORM_SECRETS,
} from '../domain/platform.ts'

import { takeOptionalVariable } from './environment.ts'
import { maskSecret } from './github.ts'

import type { DeployEnvironment } from '../domain/environment.ts'
import type {
	CloudflareCredentials,
	HetznerCredentials,
	PlatformCredentials,
} from '../domain/platform.ts'

export type ReleaseCredentials = {
	readonly cloudflare: () => Promise<CloudflareCredentials>
	readonly provisioning: () => Promise<PlatformCredentials>
	readonly hetzner: () => Promise<HetznerCredentials>
	readonly application: (
		names: readonly string[],
		environment: DeployEnvironment | undefined,
	) => Promise<Readonly<Record<string, string>>>
}

function takeMasked(name: string): string | undefined {
	const secret = takeOptionalVariable(name)
	if (secret) maskSecret(secret)
	return secret
}

export function takeDirectCredentials(): ReleaseCredentials {
	const { cloudflareToken, cloudflareAccount, statePassphrase } =
		PLATFORM_SECRETS
	const { hetznerToken, tailscaleId, tailscaleSecret } = HETZNER_SECRETS
	const secrets = new Map(
		DIRECT_RELEASE_SECRETS.map(name => [name, takeMasked(name)]),
	)
	const required = (
		name: (typeof DIRECT_RELEASE_SECRETS)[number],
	): string => {
		const secret = secrets.get(name)
		if (!secret)
			throw new Error(
				`Set the GitHub Actions secret ${name} for this release`,
			)
		return secret
	}
	const cloudflare = (): CloudflareCredentials => ({
		cloudflareToken: required(cloudflareToken),
		cloudflareAccount: required(cloudflareAccount),
	})
	const provisioning = (): PlatformCredentials => ({
		...cloudflare(),
		statePassphrase: required(statePassphrase),
	})
	return {
		cloudflare: async () => cloudflare(),
		provisioning: async () => provisioning(),
		hetzner: async () => ({
			...provisioning(),
			hetznerToken: required(hetznerToken),
			tailscaleId: required(tailscaleId),
			tailscaleSecret: required(tailscaleSecret),
		}),
		application: async names =>
			directAppSecrets(secrets.get(APP_SECRETS_VARIABLE), names),
	}
}

function directAppSecrets(
	raw: string | undefined,
	names: readonly string[],
): Readonly<Record<string, string>> {
	const decodeApp = decoder(
		message => new Error(`${APP_SECRETS_VARIABLE}: ${message}`),
	)
	let parsed: unknown = {}
	if (raw) {
		try {
			parsed = JSON.parse(raw)
		} catch {
			throw new Error(
				`${APP_SECRETS_VARIABLE} must be a valid JSON object of strings`,
			)
		}
	}
	const appSecrets = new Map(
		Object.entries(decodeApp.stringRecord(parsed, 'application secrets')),
	)
	for (const secret of appSecrets.values()) if (secret) maskSecret(secret)
	return Object.fromEntries(
		names.map(name => {
			const secret = appSecrets.get(name)
			if (typeof secret !== 'string')
				throw new Error(
					`${APP_SECRETS_VARIABLE} is missing the required secret ${name}`,
				)
			return [name, secret]
		}),
	)
}
