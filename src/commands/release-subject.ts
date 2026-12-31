import { workerVersionMessage } from '../adapters/cloudflare-api.ts'
import { branchTip, readFileAt } from '../adapters/github-api.ts'
import { subjectForFrom, subjectsFrom } from '../adapters/subject-reader.ts'
import { declarationFile, refuseSharedNames } from '../domain/deployable.ts'
import { PRODUCTION } from '../domain/environment.ts'
import { linked, linksOf } from '../domain/links.ts'

import type { Account } from '../adapters/cloudflare-api.ts'
import type { GitHub } from '../adapters/github-api.ts'
import type { Deployable, DeployEntry } from '../domain/deployable.ts'
import type { DeployEvent } from '../domain/occasion.ts'
import type { ServingRevision } from '../domain/release-policy.ts'
import type { Subject } from '../domain/subject.ts'

const SHORT_COMMIT = /^[0-9a-f]{7}$/u
const FULL_COMMIT = /^[0-9a-f]{40}$/u

async function committedWorkerHealthPath(
	api: GitHub,
	repository: string,
	expected: Deployable,
	message: string | undefined,
): Promise<string> {
	if (
		!message ||
		(!SHORT_COMMIT.test(message) && !FULL_COMMIT.test(message))
	) {
		throw new Error('the Worker version has no NextNode commit message')
	}
	const { commit } = await branchTip(api, message)
	if (!FULL_COMMIT.test(commit) || !commit.startsWith(message)) {
		throw new Error(
			`the Worker version commit ${message} could not be resolved`,
		)
	}
	const { deployable, declaration } = await subjectForFrom(
		repository,
		expected.directory,
		file => readFileAt(api, file, commit),
		expected.environment,
	)
	if (declaration.kind !== 'worker' || deployable.name !== expected.name) {
		throw new Error(
			`commit ${commit} does not declare Worker ${expected.name} in ${expected.directory}`,
		)
	}
	return declaration.healthPath
}

export async function restoredWorkerHealthPath(
	{ api, event }: { readonly api: GitHub; readonly event: DeployEvent },
	account: Account,
	expected: Deployable,
	revision: ServingRevision,
): Promise<string> {
	const paths = await Promise.all(
		revision.distribution.map(async ({ version }): Promise<string> => {
			const message = await workerVersionMessage(
				account,
				expected.name,
				version,
			)
			return committedWorkerHealthPath(
				api,
				event.repository,
				expected,
				message,
			)
		}),
	)
	const [path] = paths
	if (!path || paths.some(other => other !== path)) {
		throw new Error(
			'the restored Worker versions do not declare a common health path',
		)
	}
	return path
}

function declaredHostnamesOf({ declaration }: Subject): readonly string[] {
	switch (declaration.kind) {
		case 'worker':
			return declaration.domain ? [declaration.domain] : []
		case 'hetzner':
			return [
				...declaration.services.flatMap(({ route }) =>
					route ? [route.hostname] : [],
				),
				...declaration.buckets.flatMap(({ hostname }) =>
					hostname ? [hostname] : [],
				),
			]
		case 'package':
			return []
		default:
			throw new Error('Unsupported deployable declaration')
	}
}

export type CommittedSubject = Subject & {
	readonly declaredHostnames: ReadonlySet<string>
}

// What the commit deploys from the requested directory, read through the API. The matrix
// entry is a request: the release goes on only when the commit derives the same
// deployable and environment from that directory, and it links the addresses the commit
// declares in the sibling directories for that same environment.
export async function committedSubject(
	api: GitHub,
	event: DeployEvent,
	requested: DeployEntry,
): Promise<CommittedSubject> {
	const { directory } = requested
	const readAtHead = (file: string): Promise<string> =>
		readFileAt(api, file, event.headSha)
	const targets = await subjectsFrom(event.repository, directory, readAtHead)
	const subject = targets.find(
		entry => entry.deployable.environment === requested.environment,
	)
	if (!subject)
		throw new Error(
			`${declarationFile(directory)} does not enable ${requested.environment ?? 'package'}`,
		)
	const { name, kind, environment } = subject.deployable
	if (
		name !== requested.name ||
		kind !== requested.kind ||
		environment !== requested.environment
	) {
		throw new Error(
			`The commit deploys ${directory} as the ${kind} ${name}, and this job was asked for the ${requested.kind} ${requested.name}`,
		)
	}
	if (kind === 'package') return { ...subject, declaredHostnames: new Set() }
	const siblings = (
		await Promise.all(
			requested.siblings.map(declaring =>
				subjectsFrom(event.repository, declaring, readAtHead),
			),
		)
	).flat()
	const targetEnvironment = environment ?? PRODUCTION
	const sameEnvironmentSiblings = siblings.filter(
		entry => entry.deployable.environment === targetEnvironment,
	)
	const repository = [subject, ...sameEnvironmentSiblings]
	refuseSharedNames(repository.map(entry => entry.deployable))
	return {
		...linked(subject, linksOf(repository, targetEnvironment)),
		declaredHostnames: new Set(
			[...targets, ...siblings].flatMap(declaredHostnamesOf),
		),
	}
}
