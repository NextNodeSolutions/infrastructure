import { join } from 'node:path'

import { requiredVariable } from '../adapters/environment.ts'
import { readPullRequestEvent } from '../adapters/event.ts'
import { readOptionalFile } from '../adapters/files.ts'
import { revisionAt } from '../adapters/git.ts'
import { takeGitHub } from '../adapters/github-api.ts'
import { annotateWarning, writeSummary } from '../adapters/github.ts'
import { isRegistered } from '../adapters/npm.ts'
import { programRoot } from '../adapters/relocation.ts'
import {
	callerState,
	PR_CALLER,
	PR_WORKFLOW_PATH,
} from '../domain/deploy-caller.ts'
import { publishesToNpm } from '../domain/deploy-commands.ts'
import {
	callerRefusal,
	NOT_A_PROPOSAL,
	NOTHING_DECLARED,
	renderCallerFix,
	renderLinksByEnvironment,
	renderProposal,
} from '../domain/deploy-summary.ts'
import { isExternalOwner } from '../domain/external-repository.ts'
import { renderNpmSetup } from '../domain/npm-setup.ts'
import { proposes } from '../domain/occasion.ts'
import { DEPLOY_WORKFLOW_PATH } from '../domain/platform.ts'
import { refusal } from '../domain/refusal.ts'

import { survey } from './deploy-survey.ts'
import { externalPlanRows } from './external-release.ts'

import type { PlanRow } from '../domain/deploy-summary.ts'
import type { NpmSetupRow } from '../domain/npm-setup.ts'

// A repository that declares a deployable deploys through the platform's caller alone,
// so a pull request that would merge anything else into the default branch fails here.
function refuseUnlessCaller(project: string): void {
	const state = callerState(
		readOptionalFile(join(project, DEPLOY_WORKFLOW_PATH)),
	)
	if (state === 'in place') return
	writeSummary(renderCallerFix(state))
	throw refusal(DEPLOY_WORKFLOW_PATH, callerRefusal(state))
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

// The job that says what a merge of a pull request would deploy, and refuses a merge
// that would leave the repository without the caller. It deploys nothing.
export async function deployPlan(): Promise<void> {
	const project = requiredVariable('GITHUB_WORKSPACE')
	const event = readPullRequestEvent()
	const api = takeGitHub(event)
	if (!proposes(event)) return writeSummary(NOT_A_PROPOSAL)
	if (
		isExternalOwner(event.owner) &&
		readOptionalFile(join(project, PR_WORKFLOW_PATH)) !== PR_CALLER
	) {
		throw refusal(
			PR_WORKFLOW_PATH,
			'use the canonical pull request caller from pnpm setup-external --print-pr',
		)
	}
	const surveyed = await survey(project, event, api)
	if (!surveyed) return writeSummary(NOTHING_DECLARED)
	refuseUnlessCaller(project)
	const repository = `${event.owner}/${event.repository}`
	const rows = externalPlanRows(
		programRoot(),
		event,
		surveyed.rows,
		surveyed.subjects,
	)
	const npmPackages = await npmSetupRows(rows)
	for (const { name, registry } of npmPackages) {
		if (registry === 'not visible') {
			annotateWarning(
				`${name} has no visible public npm entry. Open the Deploy plan summary for first-time setup.`,
			)
		}
	}
	const plan = renderProposal({
		commit: event.headSha,
		rows,
		programRevision: await revisionAt(programRoot()),
	})
	const setup = renderNpmSetup(repository, npmPackages)
	writeSummary(
		(setup ? `${plan}\n${setup}` : plan) +
			renderLinksByEnvironment(surveyed.links),
	)
}
