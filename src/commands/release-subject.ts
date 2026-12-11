import { readFileAt } from '../adapters/github-api.ts'
import { subjectFrom } from '../adapters/subject-reader.ts'
import { refuseSharedNames } from '../domain/deployable.ts'
import { linked, linksOf } from '../domain/links.ts'

import type { GitHub } from '../adapters/github-api.ts'
import type { DeployEntry } from '../domain/deployable.ts'
import type { PullRequestEvent } from '../domain/occasion.ts'
import type { Subject } from '../domain/subject.ts'

// What the commit deploys from the requested directory, read through the API. The matrix
// entry is a request: the release goes on only when the commit derives the same
// deployable from that directory, and it links the addresses the commit declares in the
// sibling directories, never an address discovery computed.
export async function committedSubject(
	api: GitHub,
	event: PullRequestEvent,
	requested: DeployEntry,
): Promise<Subject> {
	const { directory } = requested
	const committed = (declaring: string): Promise<Subject> =>
		subjectFrom(event.repository, declaring, file =>
			readFileAt(api, file, event.headSha),
		)
	const subject = await committed(directory)
	const { name, kind } = subject.deployable
	if (name !== requested.name || kind !== requested.kind) {
		throw new Error(
			`The commit deploys ${directory} as the ${kind} ${name}, and this job was asked for the ${requested.kind} ${requested.name}`,
		)
	}
	if (kind === 'package') return subject
	const siblings = await Promise.all(requested.siblings.map(committed))
	const repository = [subject, ...siblings]
	refuseSharedNames(repository.map(entry => entry.deployable))
	return linked(subject, linksOf(repository))
}
