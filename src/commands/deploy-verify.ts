import { requiredVariable } from '../adapters/environment.ts'
import { readPushEvent } from '../adapters/event.ts'
import { takeGitHub } from '../adapters/github-api.ts'
import { hasRequiredReviewers } from '../adapters/github-environments.ts'
import { writeOutputs } from '../adapters/github.ts'
import { dropRunIdentity } from '../adapters/run-identity.ts'
import { verifyOutputs } from '../domain/deploy-outputs.ts'
import { ENVIRONMENT_SPECS } from '../domain/environment.ts'
import { ENVIRONMENTS_SETUP } from '../domain/platform.ts'

import { prepareRelease } from './deploy-job.ts'
import { assignedTarget, refuseUnexpectedImages } from './hetzner-job.ts'

// Runs inside the Release job before any OIDC credential is used (including Tailscale):
// proves this run follows a push to the default branch and holds its live tip, verifies
// the committed declaration and environment gate, and checks the artifact holds plain files.
export async function deployVerify(): Promise<void> {
	const workspace = requiredVariable('GITHUB_WORKSPACE')
	const event = readPushEvent()
	const api = takeGitHub(event)
	dropRunIdentity()
	const { root, subject, artifact } = await prepareRelease(
		api,
		event,
		workspace,
		() => 'plain',
	)
	const { deployable, declaration } = subject
	if (deployable.approval && deployable.environment) {
		const { githubEnvironment } = ENVIRONMENT_SPECS[deployable.environment]
		if (!(await hasRequiredReviewers(api, githubEnvironment))) {
			throw new Error(
				`GitHub environment ${githubEnvironment} requires approval reviewers before deploying ${deployable.name}. Run ${ENVIRONMENTS_SETUP} or add required reviewers in repository settings`,
			)
		}
	}
	switch (declaration.kind) {
		// Their release reads the artifact against the committed declaration.
		case 'worker':
		case 'package':
			break
		case 'hetzner':
			assignedTarget(root, event.repositoryId, deployable, declaration)
			refuseUnexpectedImages(artifact, declaration)
			break
		default:
			throw new Error('Unsupported deployable declaration')
	}
	writeOutputs(verifyOutputs(root, declaration.kind))
}
