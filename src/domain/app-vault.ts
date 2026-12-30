import {
	APP_VAULT_AUDIENCE,
	APP_VAULT_VARIABLES,
	decodeVaultConfig,
	requiredIdentifier,
} from './platform.ts'

import type { RawVaultConfig, VaultConfig } from './platform.ts'

export type RawAppVault = {
	readonly [Key in keyof typeof APP_VAULT_VARIABLES]: string | undefined
}

// Compares the identifiers as decoded: raw ones that differ only by surrounding
// whitespace would name the platform's own vault.
export function decodeAppVaultConfig(
	platform: RawVaultConfig,
	app: RawAppVault,
	environment: string,
): VaultConfig {
	if (!app.project || !app.identity)
		throw new Error(
			`Application runtime secrets need the GitHub Actions variables ${APP_VAULT_VARIABLES.project} and ${APP_VAULT_VARIABLES.identity}: set them to the repository's own Infisical project and its OIDC identity`,
		)
	const platformVault = decodeVaultConfig(platform)
	const project = requiredIdentifier(app.project, APP_VAULT_VARIABLES.project)
	const identity = requiredIdentifier(
		app.identity,
		APP_VAULT_VARIABLES.identity,
	)
	if (
		project === platformVault.project ||
		identity === platformVault.identity
	)
		throw new Error(
			'Application runtime secrets require a separate repository vault and OIDC identity',
		)
	return {
		...platformVault,
		project,
		identity,
		environment,
		audience: APP_VAULT_AUDIENCE,
	}
}
