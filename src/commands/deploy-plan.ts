import { join } from 'node:path'

import { requiredVariable } from '../adapters/environment.ts'
import { readPullRequestEvent } from '../adapters/event.ts'
import { readOptionalFile } from '../adapters/files.ts'
import { revisionAt } from '../adapters/git.ts'
import { takeGitHub } from '../adapters/github-api.ts'
import { hasRequiredReviewers } from '../adapters/github-environments.ts'
import { annotateWarning, writeSummary } from '../adapters/github.ts'
import { isRegistered } from '../adapters/npm.ts'
import { programRoot } from '../adapters/relocation.ts'
import { callerState } from '../domain/deploy-caller.ts'
import { publishesToNpm } from '../domain/deploy-commands.ts'
import {
	callerRefusal,
	NOT_A_PROPOSAL,
	NOTHING_DECLARED,
	renderCallerFix,
	renderEnvironmentProtectionFix,
	renderLinksByEnvironment,
	renderProposal,
} from '../domain/deploy-summary.ts'
import { declarationFile } from '../domain/deployable.ts'
import {
	DEPLOY_ENVIRONMENTS,
	ENVIRONMENT_SPECS,
} from '../domain/environment.ts'
import { renderNpmSetup } from '../domain/npm-setup.ts'
import { proposes } from '../domain/occasion.ts'
import { DEPLOY_WORKFLOW_PATH, ENVIRONMENTS_SETUP } from '../domain/platform.ts'
import { refusal } from '../domain/refusal.ts'

import { survey } from './deploy-survey.ts'

import type { GitHub } from '../adapters/github-api.ts'
import type { PlanRow } from '../domain/deploy-summary.ts'
import type { NpmSetupRow } from '../domain/npm-setup.ts'
import type { Survey } from './deploy-survey.ts'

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

async function refuseUnlessGatedEnvironmentsProtected(
	api: GitHub,
	repository: string,
	subjects: Survey['subjects'],
): Promise<void> {
	const gated = DEPLOY_ENVIRONMENTS.filter(environment =>
		subjects.some(
			({ deployable }) =>
				deployable.environment === environment && deployable.approval,
		),
	).map(environment => ENVIRONMENT_SPECS[environment].githubEnvironment)
	if (!gated.length) return
	const checked = await Promise.all(
		gated.map(
			async environment =>
				[
					environment,
					await hasRequiredReviewers(api, environment),
				] as const,
		),
	)
	const missing = checked
		.filter(([, isProtected]) => !isProtected)
		.map(([environment]) => environment)
	if (!missing.length) return
	writeSummary(renderEnvironmentProtectionFix(repository, missing))
	const firstFile = subjects[0]
		? declarationFile(subjects[0].deployable.directory)
		: DEPLOY_WORKFLOW_PATH
	throw refusal(
		firstFile,
		`GitHub environments ${missing.join(', ')} require approval reviewers before deploying. Run ${ENVIRONMENTS_SETUP} or add required reviewers in repository settings`,
	)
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
// that would leave the repository without the caller or without approval gates. It deploys nothing.
export async function deployPlan(): Promise<void> {
	const project = requiredVariable('GITHUB_WORKSPACE')
	const event = readPullRequestEvent()
	const api = takeGitHub(event)
	if (!proposes(event)) return writeSummary(NOT_A_PROPOSAL)
	const surveyed = await survey(project, event, api)
	if (!surveyed) return writeSummary(NOTHING_DECLARED)
	refuseUnlessCaller(project)
	const repository = `${event.owner}/${event.repository}`
	await refuseUnlessGatedEnvironmentsProtected(
		api,
		repository,
		surveyed.subjects,
	)
	const npmPackages = await npmSetupRows(surveyed.rows)
	for (const { name, registry } of npmPackages) {
		if (registry === 'not visible') {
			annotateWarning(
				`${name} has no visible public npm entry. Open the Deploy plan summary for first-time setup.`,
			)
		}
	}
	const plan = renderProposal({
		commit: event.headSha,
		rows: surveyed.rows,
		programRevision: await revisionAt(programRoot()),
	})
	const setup = renderNpmSetup(repository, npmPackages)
	writeSummary(
		(setup ? `${plan}\n${setup}` : plan) +
			renderLinksByEnvironment(surveyed.links),
	)
}
