import { EXTERNAL_WORKFLOW_PATH } from './deploy-caller.ts'
import { ENVIRONMENT_SPECS } from './environment.ts'
import {
	APP_SECRETS_VARIABLE,
	APP_VAULT_AUDIENCE,
	APP_VAULT_VARIABLES,
	DEPLOY_BRANCH,
	HETZNER_SECRETS,
	PLATFORM_SECRETS,
	RELEASE_WORKFLOW_REF,
	TAILSCALE_CLIENT_VARIABLES,
	VAULT_DEFAULTS,
	VAULT_VARIABLES,
} from './platform.ts'

import type { DeployEnvironment, EnvironmentSetupEntry } from './environment.ts'
import type { Subject } from './subject.ts'

const JSON_INDENT = 2
const REPOSITORY_ID = /^[1-9][0-9]*$/u
const REPOSITORY_NAME = /^[a-z\d-]+\/[a-z\d_.-]+$/iu

type ExternalRepository = {
	readonly name: string
	readonly id: string
	readonly ownerId: string
}

type ReleaseTrigger = 'push' | 'workflow_dispatch'

export function externalClaims(
	{ name: repository, id: repositoryId, ownerId }: ExternalRepository,
	environment: DeployEnvironment,
	event: ReleaseTrigger,
	isImmutable = false,
): Readonly<Record<string, string>> {
	if (
		!REPOSITORY_NAME.test(repository) ||
		!REPOSITORY_ID.test(repositoryId) ||
		(ownerId && !REPOSITORY_ID.test(ownerId))
	) {
		throw new Error(
			'Expected an exact GitHub repository name and immutable ID',
		)
	}
	const [owner, name] = repository.split('/')
	const subjectRepository = isImmutable
		? `${owner}@${ownerId}/${name}@${repositoryId}`
		: repository
	const { githubEnvironment } = ENVIRONMENT_SPECS[environment]
	return {
		sub: `repo:${subjectRepository}:environment:${githubEnvironment}`,
		repository,
		repository_id: repositoryId,
		ref: `refs/heads/${DEPLOY_BRANCH}`,
		workflow_ref: `${repository}/${EXTERNAL_WORKFLOW_PATH}@refs/heads/${DEPLOY_BRANCH}`,
		job_workflow_ref: RELEASE_WORKFLOW_REF,
		environment: githubEnvironment,
		event_name: event,
	}
}

function usesAppSecrets({ declaration }: Subject): boolean {
	if (declaration.kind === 'worker') return declaration.secrets.length > 0
	return (
		declaration.kind === 'hetzner' &&
		declaration.services.some(service => service.secrets.length > 0)
	)
}

export function renderExternalSetup(
	repository: ExternalRepository,
	environments: readonly EnvironmentSetupEntry[],
	subjects: readonly Subject[],
): readonly string[] {
	const { name, id } = repository
	const hasAppVault = subjects.some(usesAppSecrets)
	if (!environments.length)
		return [
			`${name} (repository ID ${id})`,
			'npm-only releases use npm Trusted Publishing. Run pnpm setup-npm from this platform checkout.',
		]
	return [
		`${name} (repository ID ${id})`,
		'\nOption A - Tailscale WIF and Infisical OIDC (recommended)',
		`GitHub repository secret: ${VAULT_VARIABLES.url}`,
		`GitHub repository variables: ${[VAULT_VARIABLES.project, ...(hasAppVault ? [APP_VAULT_VARIABLES.project] : []), ...environments.map(({ environment }) => TAILSCALE_CLIENT_VARIABLES[environment])].join(', ')}`,
		'Issuer: https://token.actions.githubusercontent.com',
		`Infisical platform identity audience: ${VAULT_DEFAULTS.audience}`,
		...(hasAppVault
			? [
					`Infisical separate app identity audience: ${APP_VAULT_AUDIENCE}`,
				]
			: []),
		...environments.flatMap(entry =>
			environmentClaims(repository, entry, subjects),
		),
		'\nOption B - GitHub Actions secrets',
		`Leave ${VAULT_VARIABLES.url} unset. Set the applicable credentials as repository or environment secrets.`,
		`Cloudflare: ${PLATFORM_SECRETS.cloudflareToken}, ${PLATFORM_SECRETS.cloudflareAccount}`,
		`Pulumi provisioning: ${PLATFORM_SECRETS.statePassphrase}`,
		`Hetzner adds: ${Object.values(HETZNER_SECRETS).join(', ')} (authorize the OAuth client for the release CI and server tags).`,
		`Application secrets: ${APP_SECRETS_VARIABLE}, a JSON object mapping declared secret names to string values.`,
	]
}

function environmentClaims(
	repository: ExternalRepository,
	{ environment, githubEnvironment }: EnvironmentSetupEntry,
	subjects: readonly Subject[],
): readonly string[] {
	const targets = subjects.filter(
		({ deployable }) => deployable.environment === environment,
	)
	const identityVariables = [
		VAULT_VARIABLES.identity,
		...(targets.some(usesAppSecrets) ? [APP_VAULT_VARIABLES.identity] : []),
	]
	const events: ReleaseTrigger[] = []
	if (targets.some(({ deployable }) => !deployable.approval))
		events.push('push')
	if (environment !== 'dev') events.push('workflow_dispatch')
	return [
		`\n${githubEnvironment} (main-only)`,
		`Tailscale audience: api.tailscale.com/<client-id>. Tag: ${ENVIRONMENT_SPECS[environment].ciTag}`,
		`GitHub environment identity variables: ${identityVariables.join(', ')}`,
		'Exact OIDC claims for each allowed trigger:',
		...events.flatMap(event => [
			JSON.stringify(
				externalClaims(repository, environment, event),
				null,
				JSON_INDENT,
			),
			`For a repository using immutable subjects, use ${externalClaims(repository, environment, event, true).sub} as sub.`,
		]),
	]
}
