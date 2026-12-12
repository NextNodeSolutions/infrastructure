import { requiredVariable } from '../adapters/environment.ts'
import { readPushEvent } from '../adapters/event.ts'
import { revisionAt } from '../adapters/git.ts'
import { takeGitHub } from '../adapters/github-api.ts'
import { writeOutputs, writeSummary } from '../adapters/github.ts'
import { programRoot } from '../adapters/relocation.ts'
import { publishesToNpm } from '../domain/deploy-commands.ts'
import { deployOutputs, NOTHING_TO_DEPLOY } from '../domain/deploy-outputs.ts'
import {
	NOT_DEFAULT_BRANCH,
	NOTHING_DECLARED,
	renderLinksByEnvironment,
	renderRelease,
} from '../domain/deploy-summary.ts'
import { deploys } from '../domain/occasion.ts'

import { isNpmWorkflow } from './deploy-job.ts'
import { survey } from './deploy-survey.ts'

import type { PlanRow } from '../domain/deploy-summary.ts'
import type { Deployable } from '../domain/deployable.ts'

// The repository's deploy.yml calls both workflows on every push: each deploys its kinds.
type DeployRoute = 'release workflow' | 'npm workflow'

// Why a run leaves a kind of deployable to the other run, or nothing when it deploys it.
const ROUTED_ELSEWHERE: Record<
	DeployRoute,
	Record<Deployable['kind'], string | undefined>
> = {
	'release workflow': {
		worker: undefined,
		hetzner: undefined,
		package: 'publishes through the Publish npm packages workflow',
	},
	'npm workflow': {
		worker: 'Workers deploy through the Deploy workflow',
		hetzner: 'Hetzner services deploy through the Deploy workflow',
		package: undefined,
	},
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
// which reads the commit again before it acts. A push to any other branch than the
// default one asks for nothing, so the run ends green with no build and no release.
export async function deployDiscover(): Promise<void> {
	const project = requiredVariable('GITHUB_WORKSPACE')
	const event = readPushEvent()
	const api = takeGitHub(event)
	if (!deploys(event)) {
		nothing(NOT_DEFAULT_BRANCH)
		return
	}
	const surveyed = await survey(project, event, api)
	if (!surveyed) {
		nothing(NOTHING_DECLARED)
		return
	}
	const { checkout } = surveyed
	const npmWorkflow = isNpmWorkflow()
	const rows = routeRows(
		surveyed.rows,
		npmWorkflow ? 'npm workflow' : 'release workflow',
	)
	if (npmWorkflow) {
		const packages = rows
			.filter(row => publishesToNpm(row.deployable.kind))
			.map(row => row.deployable.package)
		writeOutputs({ packages: JSON.stringify(packages) })
	}
	const declaredDirectories = [
		...new Set(
			rows
				.filter(({ deployable }) => deployable.kind !== 'package')
				.map(({ deployable }) => deployable.directory),
		),
	]
	writeOutputs(
		deployOutputs({
			toolchain: checkout.toolchain,
			executor: checkout.executor,
			deployables: rows
				.filter(row => row.verdict.deploys)
				.map(row => row.deployable),
			declared: declaredDirectories,
		}),
	)
	writeSummary(
		renderRelease({
			commit: event.headSha,
			rows,
			programRevision: await revisionAt(programRoot()),
		}) + renderLinksByEnvironment(surveyed.links),
	)
}
