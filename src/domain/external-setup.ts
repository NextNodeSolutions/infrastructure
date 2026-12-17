import { ENVIRONMENT_SPECS } from './environment.ts'
import {
	externalAudiences,
	externalClaims,
	GITHUB_ISSUER,
} from './external-repository.ts'
import {
	APP_VAULT_VARIABLES,
	TAILSCALE_CLIENT_VARIABLES,
	VAULT_VARIABLES,
} from './platform.ts'

import type { EnvironmentSetupEntry } from './environment.ts'
import type { ExternalWorker } from './external-repository.ts'

const JSON_INDENT = 2

export type ExternalSetup = {
	readonly repository: string
	readonly id: string
	readonly ownerId: string
	readonly workers: Readonly<Record<string, ExternalWorker>>
	readonly environments: readonly ExternalEnvironmentSetup[]
}

export type ExternalEnvironmentSetup = EnvironmentSetupEntry & {
	readonly hasAppVault: boolean
}

export function renderExternalSetup({
	repository,
	id,
	ownerId,
	workers,
	environments,
}: ExternalSetup): readonly string[] {
	const audiences = externalAudiences(id)
	const hasAppVault = environments.some(
		environment => environment.hasAppVault,
	)
	const admission = {
		[id]: { repository, vaultHostnameSha256: '<sha256>', workers },
	}
	return [
		`${repository} (repository ID ${id})`,
		`Platform admission in external-repositories.json, keyed by ${id}. Replace the digest placeholder with the output of --vault-pin.`,
		JSON.stringify(admission, null, JSON_INDENT),
		`GitHub repository variables: ${repoVariables(environments).join(', ')}`,
		`GitHub repository secret (URL only): ${VAULT_VARIABLES.url}`,
		`Issuer: ${GITHUB_ISSUER}`,
		`Infisical platform identity audience: ${audiences.platform}`,
		...(hasAppVault
			? [`Infisical separate app identity audience: ${audiences.app}`]
			: []),
		...environments.flatMap(
			({
				environment,
				githubEnvironment,
				hasAppVault: hasEnvironmentVault,
			}) => [
				`\n${githubEnvironment} (main-only)`,
				`Tailscale WIF client variable: ${TAILSCALE_CLIENT_VARIABLES[environment]}`,
				`Tailscale audience: api.tailscale.com/<client-id>. Tag: ${ENVIRONMENT_SPECS[environment].ciTag}`,
				`GitHub environment identity variables: ${identityVariables(hasEnvironmentVault).join(', ')}`,
				'Exact OIDC claims for Tailscale WIF and each Infisical identity:',
				JSON.stringify(
					externalClaims(repository, id, environment),
					null,
					JSON_INDENT,
				),
				`For a repository using immutable subjects, replace sub with ${externalClaims(repository, id, environment, ownerId).sub}`,
			],
		),
	]
}

export function repoVariables(
	environments: readonly ExternalEnvironmentSetup[],
): readonly string[] {
	return [
		...environments.map(
			({ environment }) => TAILSCALE_CLIENT_VARIABLES[environment],
		),
		VAULT_VARIABLES.project,
		...(environments.some(environment => environment.hasAppVault)
			? [APP_VAULT_VARIABLES.project]
			: []),
	]
}

export function identityVariables(hasAppVault: boolean): readonly string[] {
	return [
		VAULT_VARIABLES.identity,
		...(hasAppVault ? [APP_VAULT_VARIABLES.identity] : []),
	]
}
