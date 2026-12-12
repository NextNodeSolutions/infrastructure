import { readFileSync } from 'node:fs'

import { decoder } from '../domain/decode.ts'
import { DISPATCH_ENVIRONMENTS } from '../domain/environment.ts'
import { VISIBILITIES } from '../domain/occasion.ts'

import { optionalVariable, requiredVariable } from './environment.ts'

import type { Fields } from '../domain/decode.ts'
import type {
	DeployEvent,
	DispatchEvent,
	PullRequestEvent,
	PushEvent,
	RunRepository,
} from '../domain/occasion.ts'

type Decode = ReturnType<typeof decoder>

const NOT_A_PULL_REQUEST = 'this command runs on pull request events only'
const NOT_A_PUSH = 'the npm publish workflow runs on push events only'
const NOT_A_DEPLOY =
	'the deploy workflow runs on push or workflow_dispatch events only'

// The event GitHub wrote for this run. It is the one description of the run that the
// project cannot write: the jobs that hold a credential decide from it alone.
function readEvent(decode: Decode): Fields {
	const parsed: unknown = JSON.parse(
		readFileSync(requiredVariable('GITHUB_EVENT_PATH'), 'utf8'),
	)
	return decode.record(parsed, 'the event')
}

// The id outlives a rename, so ownership keys on it.
function idOf(repository: Fields, why: string): string {
	const { id } = repository
	if (!Number.isSafeInteger(id)) {
		throw new Error(`repository.id must be an integer: ${why}`)
	}
	return String(id)
}

function numberOf(pullRequest: Fields): number {
	const { number } = pullRequest
	if (
		typeof number !== 'number' ||
		!Number.isSafeInteger(number) ||
		number <= 0
	) {
		throw new Error(
			`pull_request.number must be a positive integer: ${NOT_A_PULL_REQUEST}`,
		)
	}
	return number
}

function repositoryOf(
	decode: Decode,
	event: Fields,
	why: string,
): RunRepository {
	const repository = decode.record(event.repository, 'repository')
	return {
		owner: decode.string(decode.record(repository.owner, 'owner'), 'login'),
		repository: decode.string(repository, 'name'),
		repositoryId: idOf(repository, why),
		visibility: decode.oneOf(
			repository,
			'visibility',
			VISIBILITIES,
			'repository.visibility',
		),
		defaultBranch: decode.string(repository, 'default_branch'),
	}
}

export function readPullRequestEvent(): PullRequestEvent {
	const decode = decoder(
		message => new Error(`${message}: ${NOT_A_PULL_REQUEST}`),
	)
	const event = readEvent(decode)
	const pullRequest = decode.record(event.pull_request, 'pull_request')
	return {
		...repositoryOf(decode, event, NOT_A_PULL_REQUEST),
		number: numberOf(pullRequest),
		baseRef: decode.string(
			decode.record(pullRequest.base, 'pull_request.base'),
			'ref',
		),
		headSha: decode.string(
			decode.record(pullRequest.head, 'pull_request.head'),
			'sha',
		),
	}
}

function decodePush(decode: Decode, event: Fields, why: string): PushEvent {
	return {
		...repositoryOf(decode, event, why),
		trigger: 'push',
		ref: decode.string(event, 'ref'),
		headSha: decode.string(event, 'after'),
	}
}

function decodeDispatch(
	decode: Decode,
	event: Fields,
	why: string,
): DispatchEvent {
	const inputs = decode.record(event.inputs, 'inputs')
	return {
		...repositoryOf(decode, event, why),
		trigger: 'workflow_dispatch',
		ref: decode.string(event, 'ref'),
		headSha: requiredVariable('GITHUB_SHA'),
		environment: decode.oneOf(
			inputs,
			'environment',
			DISPATCH_ENVIRONMENTS,
			'inputs.environment',
		),
	}
}

export function readPushEvent(): PushEvent {
	const eventName = optionalVariable('GITHUB_EVENT_NAME')
	if (eventName && eventName !== 'push') {
		throw new Error(`unexpected event ${eventName}: ${NOT_A_PUSH}`)
	}
	const decode = decoder(message => new Error(`${message}: ${NOT_A_PUSH}`))
	return decodePush(decode, readEvent(decode), NOT_A_PUSH)
}

export function readDeployEvent(): DeployEvent {
	const eventName = requiredVariable('GITHUB_EVENT_NAME')
	const decode = decoder(message => new Error(`${message}: ${NOT_A_DEPLOY}`))
	if (eventName === 'push') {
		return decodePush(decode, readEvent(decode), NOT_A_DEPLOY)
	}
	if (eventName === 'workflow_dispatch') {
		return decodeDispatch(decode, readEvent(decode), NOT_A_DEPLOY)
	}
	throw new Error(`unexpected event ${eventName}: ${NOT_A_DEPLOY}`)
}

export function readWorkflowEvent(isNpm: boolean): DeployEvent {
	return isNpm ? readPushEvent() : readDeployEvent()
}
