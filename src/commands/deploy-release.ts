import { requiredVariable } from '../adapters/environment.ts'
import { readWorkflowEvent } from '../adapters/event.ts'
import { takeGitHub } from '../adapters/github-api.ts'
import {
	createDeployment,
	reportDeployment,
} from '../adapters/github-deployments.ts'
import { writeSummary } from '../adapters/github.ts'
import { takeRunIdentity } from '../adapters/run-identity.ts'
import { takeReleaseCredentials } from '../adapters/vault.ts'
import { installProfileOf } from '../domain/deploy-commands.ts'
import { short } from '../domain/deploy-selection.ts'
import { renderJobFailure, renderReleased } from '../domain/deploy-summary.ts'
import { PRODUCTION } from '../domain/environment.ts'
import { causeOf } from '../domain/refusal.ts'

import { isNpmWorkflow, prepareRelease } from './deploy-job.ts'
import { releaseHetzner } from './release-hetzner.ts'
import { releasePackage } from './release-package.ts'
import { releaseWorker } from './release-worker.ts'

import type { GitHub } from '../adapters/github-api.ts'
import type { DeploymentStatus } from '../adapters/github-deployments.ts'
import type { Released } from '../domain/deploy-summary.ts'
import type { DeployTarget } from './deploy-job.ts'

// The job that holds the credentials. It runs nothing of the project and checks out
// nothing of it: it takes the directory it is asked to release as a request, reads that
// directory's declaration from the commit through the API, and uploads the files the
// build left. It releases a push to the default branch and refuses every other.
export async function deployRelease(): Promise<void> {
	const workspace = requiredVariable('GITHUB_WORKSPACE')
	const event = readWorkflowEvent(isNpmWorkflow())
	const api = takeGitHub(event)
	const identity = takeRunIdentity()
	const credentials = takeReleaseCredentials(
		event.owner,
		identity,
		!isNpmWorkflow(),
	)
	const { root, target, subject, artifact, refuseStaleRelease } =
		await prepareRelease(api, event, workspace, kind =>
			installProfileOf(kind, 'release'),
		)
	const { declaredHostnames } = subject
	const context = {
		api,
		event,
		root,
		artifact,
		identity,
		credentials,
		declaredHostnames,
	}
	const { deployable, declaration } = subject
	const isProduction =
		!deployable.environment || deployable.environment === PRODUCTION
	await recorded(api, target, isProduction, () => {
		switch (declaration.kind) {
			case 'package':
				return releasePackage(subject, declaration, context)
			case 'worker':
				return releaseWorker(subject, declaration, context)
			case 'hetzner':
				return releaseHetzner(
					{ ...subject, declaration },
					{
						...context,
						token: api.token,
						refuseStaleRelease,
					},
				)
			default:
				throw new Error('Unsupported deployable declaration')
		}
	})
}

// GitHub keeps the record: the environment named after the deployable shows what serves,
// and its last success is the commit the next run compares with.
async function recorded(
	api: GitHub,
	{ name, commit }: DeployTarget,
	isProduction: boolean,
	release: () => Promise<Released>,
): Promise<void> {
	const at = short(commit)
	const deployment = await createDeployment(api, {
		environment: name,
		commit,
		description: `Deploy ${at}`,
		isProduction,
	})
	const report = (outcome: DeploymentStatus): Promise<void> =>
		reportDeployment(api, deployment, outcome)
	await report({
		state: 'in_progress',
		description: `Deploying ${at}`,
		url: undefined,
	})
	try {
		const released = await release()
		await report({
			state: 'success',
			description: `Deployed ${at}`,
			url: released.url,
		})
		writeSummary(renderReleased(released))
	} catch (failure: unknown) {
		const cause = causeOf(failure)
		await report({ state: 'failure', description: cause, url: undefined })
		writeSummary(renderJobFailure('release', name, failure))
		throw failure
	}
}
