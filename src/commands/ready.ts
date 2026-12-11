import { jsonVariable, optionalVariable } from '../adapters/environment.ts'
import { readPullRequestEvent } from '../adapters/event.ts'
import { isDraft, takeGitHub } from '../adapters/github-api.ts'
import { writeSummary } from '../adapters/github.ts'
import {
	decodeMergeNames,
	draftRefusal,
	renderReadiness,
} from '../domain/readiness.ts'

import type { Readiness } from '../domain/readiness.ts'

const MERGE_NAMES = 'MERGE_NAMES'
const PULL_REQUEST = 'pull_request'

async function currentReadiness(): Promise<Readiness> {
	if (optionalVariable('GITHUB_EVENT_NAME') !== PULL_REQUEST)
		return 'not a pull request'
	const event = readPullRequestEvent()
	const draft = await isDraft(takeGitHub(event), event.number)
	return draft ? 'draft' : 'ready for review'
}

export async function ready(): Promise<void> {
	const names = decodeMergeNames(jsonVariable(MERGE_NAMES), MERGE_NAMES)
	const readiness = await currentReadiness()
	writeSummary(renderReadiness(readiness, names))
	if (readiness === 'draft') throw new Error(draftRefusal(names))
}
