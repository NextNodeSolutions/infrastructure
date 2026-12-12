export const DEPLOY_ENVIRONMENTS = ['dev', 'staging', 'production'] as const
export type DeployEnvironment = (typeof DEPLOY_ENVIRONMENTS)[number]

// Production keeps the bare deployable name, so non-production environments take their
// own suffix and rename nothing that already serves.
export const PRODUCTION: DeployEnvironment = 'production'

export type GitHubEnvironment = 'development' | 'staging' | 'production'
export type VaultEnvironment = 'dev' | 'staging' | 'prod'
export type TailscaleCiTag = 'tag:ci-dev' | 'tag:ci-staging' | 'tag:ci-prod'
export type TailscaleServerTag =
	| 'tag:server-dev'
	| 'tag:server-staging'
	| 'tag:server-prod'

export type EnvironmentSpec = {
	readonly key: DeployEnvironment
	readonly githubEnvironment: GitHubEnvironment
	readonly vaultEnvironment: VaultEnvironment
	readonly ciTag: TailscaleCiTag
	readonly serverTag: TailscaleServerTag
	readonly suffix: '' | '-dev' | '-staging'
	readonly defaultApproval: boolean
	readonly allowsApprovalOptOut: boolean
}

export const ENVIRONMENT_SPECS: Readonly<
	Record<DeployEnvironment, EnvironmentSpec>
> = {
	dev: {
		key: 'dev',
		githubEnvironment: 'development',
		vaultEnvironment: 'dev',
		ciTag: 'tag:ci-dev',
		serverTag: 'tag:server-dev',
		suffix: '-dev',
		defaultApproval: false,
		allowsApprovalOptOut: false,
	},
	staging: {
		key: 'staging',
		githubEnvironment: 'staging',
		vaultEnvironment: 'staging',
		ciTag: 'tag:ci-staging',
		serverTag: 'tag:server-staging',
		suffix: '-staging',
		defaultApproval: true,
		allowsApprovalOptOut: false,
	},
	production: {
		key: 'production',
		githubEnvironment: 'production',
		vaultEnvironment: 'prod',
		ciTag: 'tag:ci-prod',
		serverTag: 'tag:server-prod',
		suffix: '',
		defaultApproval: true,
		allowsApprovalOptOut: true,
	},
}

export function environmentSpec(
	environment: DeployEnvironment,
): EnvironmentSpec {
	return ENVIRONMENT_SPECS[environment]
}

export function isDeployEnvironment(
	candidate: string,
): candidate is DeployEnvironment {
	return DEPLOY_ENVIRONMENTS.some(known => known === candidate)
}

export function decodeDeployEnvironment(
	candidate: string,
	source: string,
): DeployEnvironment {
	if (!isDeployEnvironment(candidate)) {
		throw new Error(
			`${source} must be one of ${DEPLOY_ENVIRONMENTS.join(', ')}`,
		)
	}
	return candidate
}

export function environmentName(
	base: string,
	environment: DeployEnvironment,
): string {
	return `${base}${ENVIRONMENT_SPECS[environment].suffix}`
}

// Ordered uniquely by DEPLOY_ENVIRONMENTS so shared multi-environment VPSs always receive
// a deterministic set of Tailscale server tags.
export function serverTagsFor(
	environments: readonly DeployEnvironment[],
): readonly TailscaleServerTag[] {
	const enabled = new Set(environments)
	return DEPLOY_ENVIRONMENTS.filter(environment =>
		enabled.has(environment),
	).map(environment => ENVIRONMENT_SPECS[environment].serverTag)
}

export type EnvironmentSetupEntry = {
	readonly environment: DeployEnvironment
	readonly githubEnvironment: GitHubEnvironment
	readonly requiresReviewers: boolean
}

export function environmentSetupPlan(
	targets: readonly {
		readonly environment: DeployEnvironment | undefined
		readonly approval: boolean
	}[],
): readonly EnvironmentSetupEntry[] {
	return DEPLOY_ENVIRONMENTS.flatMap(environment => {
		const matching = targets.filter(
			target => target.environment === environment,
		)
		if (!matching.length) return []
		return [
			{
				environment,
				githubEnvironment:
					ENVIRONMENT_SPECS[environment].githubEnvironment,
				requiresReviewers: matching.some(target => target.approval),
			},
		]
	})
}
