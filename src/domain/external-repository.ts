import { decoder } from './decode.ts'
import { DEPLOY_ENVIRONMENTS, ENVIRONMENT_SPECS } from './environment.ts'
import {
	APP_VAULT_AUDIENCE,
	DEPLOY_BRANCH,
	DEPLOY_WORKFLOW_PATH,
	PLATFORM_OWNER,
	RELEASE_WORKFLOW_REF,
	VAULT_DEFAULTS,
} from './platform.ts'

import type { DeployEnvironment } from './environment.ts'
import type { RunRepository } from './occasion.ts'
import type { Subject } from './subject.ts'

export const EXTERNAL_REPOSITORIES = 'external-repositories.json'
export const GITHUB_ISSUER = 'https://token.actions.githubusercontent.com'
const REPOSITORY_ID = /^[1-9][0-9]*$/u
const HOSTNAME_DIGEST = /^[a-f0-9]{64}$/u
const REPOSITORY_NAME = /^[a-z\d-]+\/[a-z\d_.-]+$/iu
const decode = decoder(
	message => new Error(`${EXTERNAL_REPOSITORIES}: ${message}`),
)

export type ExternalWorker = {
	readonly environment: DeployEnvironment
	readonly domain: string | undefined
}

export type ExternalAdmission = {
	readonly repository: string
	readonly vaultHostnameSha256: string
	readonly workers: Readonly<Record<string, ExternalWorker>>
}

export function isExternalOwner(owner: string): boolean {
	return owner.toLowerCase() !== PLATFORM_OWNER.toLowerCase()
}

// The registry is platform-owned: a malformed entry anywhere in it throws. Only a
// repository the registry does not list is "not admitted" (undefined).
export function findExternalAdmission(
	registry: unknown,
	event: Pick<RunRepository, 'owner' | 'repository' | 'repositoryId'>,
): ExternalAdmission | undefined {
	const entries = Object.entries(decode.record(registry, 'admissions')).map(
		decodeAdmission,
	)
	const repository = `${event.owner}/${event.repository}`
	return entries.find(
		([id, admission]) =>
			id === event.repositoryId &&
			admission.repository.toLowerCase() === repository.toLowerCase(),
	)?.[1]
}

export function externalAdmission(
	registry: unknown,
	event: Pick<RunRepository, 'owner' | 'repository' | 'repositoryId'>,
): ExternalAdmission {
	const admission = findExternalAdmission(registry, event)
	if (!admission) {
		throw new Error(
			`${event.owner}/${event.repository}: external repository ID ${event.repositoryId} has no platform release admission`,
		)
	}
	return admission
}

function decodeAdmission([id, value]: readonly [string, unknown]): readonly [
	string,
	ExternalAdmission,
] {
	if (!REPOSITORY_ID.test(id))
		throw new Error(`${EXTERNAL_REPOSITORIES}: invalid repository ID ${id}`)
	const entry = decode.record(value, id)
	decode.onlyKeys(entry, ['repository', 'vaultHostnameSha256', 'workers'], id)
	const repository = decode.string(entry, 'repository')
	if (!REPOSITORY_NAME.test(repository))
		throw new Error(`${id}: invalid repository name ${repository}`)
	const vaultHostnameSha256 = decode.string(entry, 'vaultHostnameSha256')
	if (!HOSTNAME_DIGEST.test(vaultHostnameSha256))
		throw new Error(`${repository}: invalid pinned vault hostname digest`)
	return [
		id,
		{
			repository,
			vaultHostnameSha256,
			workers: Object.fromEntries(
				Object.entries(decode.record(entry.workers, 'workers')).map(
					decodeWorkerEntry,
				),
			),
		},
	]
}

function decodeWorkerEntry([name, value]: readonly [
	string,
	unknown,
]): readonly [string, ExternalWorker] {
	const target = decode.record(value, name)
	decode.onlyKeys(target, ['environment', 'domain'], name)
	return [
		name,
		{
			environment: decode.oneOf(
				target,
				'environment',
				DEPLOY_ENVIRONMENTS,
			),
			domain: decode.optionalString(target, 'domain'),
		},
	]
}

export function externalAudiences(repositoryId: string): {
	readonly platform: string
	readonly app: string
} {
	if (!REPOSITORY_ID.test(repositoryId))
		throw new Error('Expected an immutable GitHub repository ID')
	return {
		platform: `${VAULT_DEFAULTS.audience}-external-${repositoryId}`,
		app: `${APP_VAULT_AUDIENCE}-external-${repositoryId}`,
	}
}

// A platform release can only request the audience for its own repository and purpose.
export type ExternalVault = {
	readonly hostnameSha256: string
	readonly audiences: ReturnType<typeof externalAudiences>
}

export function externalTargetReason(
	admission: ExternalAdmission,
	defaultBranch: string,
	{ declaration, deployable }: Subject,
): string | undefined {
	if (defaultBranch !== DEPLOY_BRANCH)
		return 'external releases require main as the default branch and run ref'
	if (declaration.kind !== 'worker' || !deployable.environment)
		return 'external platform release admission is for Workers'
	const target = Object.hasOwn(admission.workers, deployable.name)
		? admission.workers[deployable.name]
		: undefined
	if (!target || target.environment !== deployable.environment)
		return `${deployable.name} is outside the approved external Worker names and environments`
	if (deployable.environment !== 'dev' && !declaration.approval)
		return 'external staging and production require manual dispatch'
	if (declaration.domain === target.domain) return undefined
	return `${deployable.name} does not match its approved external Worker hostname`
}

export function externalClaims(
	repository: string,
	repositoryId: string,
	environment: DeployEnvironment,
	ownerId?: string,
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
	const subjectRepository = ownerId
		? `${owner}@${ownerId}/${name}@${repositoryId}`
		: repository
	const { githubEnvironment } = ENVIRONMENT_SPECS[environment]
	return {
		sub: `repo:${subjectRepository}:environment:${githubEnvironment}`,
		repository,
		repository_id: repositoryId,
		ref: `refs/heads/${DEPLOY_BRANCH}`,
		workflow_ref: `${repository}/${DEPLOY_WORKFLOW_PATH}@refs/heads/${DEPLOY_BRANCH}`,
		job_workflow_ref: RELEASE_WORKFLOW_REF,
		environment: githubEnvironment,
		event_name: environment === 'dev' ? 'push' : 'workflow_dispatch',
	}
}
