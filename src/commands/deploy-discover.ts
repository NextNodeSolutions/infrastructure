import { join } from 'node:path'

import { currentRun, requiredVariable } from '../adapters/environment.ts'
import { readPullRequestEvent } from '../adapters/event.ts'
import { hasFile } from '../adapters/files.ts'
import { revisionAt } from '../adapters/git.ts'
import { takeGitHub } from '../adapters/github-api.ts'
import { isRequiredDeploy } from '../adapters/github-release-proof.ts'
import { writeOutputs, writeSummary } from '../adapters/github.ts'
import { programRoot } from '../adapters/relocation.ts'
import { deployOutputs, NOTHING_TO_DEPLOY } from '../domain/deploy-outputs.ts'
import {
	NOT_STANDING,
	NOTHING_DECLARED,
	renderRelease,
} from '../domain/deploy-summary.ts'
import { occasionOf } from '../domain/occasion.ts'
import { DEPLOY_WORKFLOW_PATH } from '../domain/platform.ts'

import { survey } from './deploy-survey.ts'

import type { PlanRow } from '../domain/deploy-summary.ts'
import type { Deployable } from '../domain/deployable.ts'

type DeployRoute = 'ruleset' | 'ruleset with npm caller' | 'npm caller'

// Why a run leaves a kind of deployable to the other run.
const ROUTED_ELSEWHERE: Record<
	DeployRoute,
	Partial<Record<Deployable['kind'], string>>
> = {
	ruleset: {},
	'ruleset with npm caller': {
		package: 'publishes through the package repository workflow',
	},
	'npm caller': { worker: 'Workers deploy through the organization ruleset' },
}

function routeRows(
	rows: readonly PlanRow[],
	route: DeployRoute,
): readonly PlanRow[] {
	return rows.map(row => {
		const reason = ROUTED_ELSEWHERE[route][row.deployable.kind]
		if (reason === undefined) return row
		return {
			deployable: row.deployable,
			verdict: { deploys: false, reason },
		}
	})
}

function nothing(summary: string): void {
	writeOutputs(NOTHING_TO_DEPLOY)
	writeSummary(summary)
}

// The job that decides what a run deploys. It reads the project's files and runs its
// package manager, so its token only reads: what it decides is a request to the release,
// which reads the commit again before it acts. A pull request that is not the standing
// one asks for nothing, so the run ends green with no build and no release.
export async function deployDiscover(): Promise<void> {
	const project = requiredVariable('GITHUB_WORKSPACE')
	const event = readPullRequestEvent()
	const api = takeGitHub(event)
	if (occasionOf(event) !== 'release') {
		nothing(NOT_STANDING)
		return
	}
	const surveyed = await survey(project, event, api)
	if (!surveyed) {
		nothing(NOTHING_DECLARED)
		return
	}
	const { checkout } = surveyed
	const isRulesetRun = await isRequiredDeploy(api, currentRun().runId)
	const hasCaller = hasFile(join(project, DEPLOY_WORKFLOW_PATH))
	const ruleset = hasCaller ? 'ruleset with npm caller' : 'ruleset'
	const rows = routeRows(surveyed.rows, isRulesetRun ? ruleset : 'npm caller')
	writeOutputs(
		deployOutputs({
			toolchain: checkout.toolchain,
			executor: checkout.executor,
			deployables: rows
				.filter(row => row.verdict.deploys)
				.map(row => row.deployable),
		}),
	)
	writeSummary(
		renderRelease({
			commit: event.headSha,
			rows,
			programRevision: await revisionAt(programRoot()),
		}),
	)
}
