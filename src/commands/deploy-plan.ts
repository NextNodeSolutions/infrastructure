import { requiredVariable } from '../adapters/environment.ts'
import { readPullRequestEvent } from '../adapters/event.ts'
import { revisionAt } from '../adapters/git.ts'
import { takeGitHub } from '../adapters/github-api.ts'
import { hasStandingPullRequest } from '../adapters/github-standing.ts'
import {
	annotateWarning,
	writeOutputs,
	writeSummary,
} from '../adapters/github.ts'
import { isRegistered } from '../adapters/npm.ts'
import { programRoot } from '../adapters/relocation.ts'
import { publishesToNpm } from '../domain/deploy-commands.ts'
import { planOutputs } from '../domain/deploy-outputs.ts'
import {
	NOT_A_PROPOSAL,
	NOTHING_DECLARED,
	renderLinks,
	renderProposal,
	STANDING_MISSING,
} from '../domain/deploy-summary.ts'
import { renderNpmSetup } from '../domain/npm-setup.ts'
import { occasionOf, opensStanding } from '../domain/occasion.ts'

import { survey } from './deploy-survey.ts'

import type { GitHub } from '../adapters/github-api.ts'
import type { Standing } from '../domain/deploy-outputs.ts'
import type { PlanRow } from '../domain/deploy-summary.ts'
import type { NpmSetupRow } from '../domain/npm-setup.ts'
import type { PullRequestEvent } from '../domain/occasion.ts'

function nothing(summary: string): void {
	writeOutputs(planOutputs('not looked for'))
	writeSummary(summary)
}

async function standingOf(
	api: GitHub,
	event: PullRequestEvent,
): Promise<Standing> {
	if (!opensStanding(event)) return 'not looked for'
	return (await hasStandingPullRequest(api, event)) ? 'open' : 'missing'
}

function npmSetupRows(
	rows: readonly PlanRow[],
): Promise<readonly NpmSetupRow[]> {
	return Promise.all(
		rows
			.filter(
				({ deployable, verdict }) =>
					publishesToNpm(deployable.kind) && verdict.deploys,
			)
			.map(async ({ deployable }): Promise<NpmSetupRow> => ({
				name: deployable.package,
				registry: (await isRegistered(deployable.package))
					? 'listed'
					: 'not visible',
			})),
	)
}

// The job that says what a merge of a pull request would deploy, and whether the
// pull request that deployments run on is there to deploy it. It deploys nothing.
export async function deployPlan(): Promise<void> {
	const project = requiredVariable('GITHUB_WORKSPACE')
	const event = readPullRequestEvent()
	const api = takeGitHub(event)
	if (occasionOf(event) !== 'proposal') return nothing(NOT_A_PROPOSAL)
	const surveyed = await survey(project, event, api)
	if (!surveyed) return nothing(NOTHING_DECLARED)
	const [standing, npmPackages] = await Promise.all([
		standingOf(api, event),
		npmSetupRows(surveyed.rows),
	])
	if (standing === 'missing') annotateWarning(STANDING_MISSING)
	for (const { name, registry } of npmPackages) {
		if (registry === 'not visible') {
			annotateWarning(
				`${name} has no visible public npm entry. Open the Deploy plan summary for first-time setup.`,
			)
		}
	}
	writeOutputs(planOutputs(standing))
	const plan = renderProposal(
		{
			commit: event.headSha,
			rows: surveyed.rows,
			programRevision: await revisionAt(programRoot()),
		},
		standing,
	)
	const setup = renderNpmSetup(
		`${event.owner}/${event.repository}`,
		npmPackages,
	)
	writeSummary(
		(setup ? `${plan}\n${setup}` : plan) + renderLinks(surveyed.links),
	)
}
