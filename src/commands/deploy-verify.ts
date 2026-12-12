import { requiredVariable } from '../adapters/environment.ts'
import { readWorkflowEvent } from '../adapters/event.ts'
import { takeGitHub } from '../adapters/github-api.ts'
import { writeOutputs } from '../adapters/github.ts'
import { dropRunIdentity } from '../adapters/run-identity.ts'
import { verifyOutputs } from '../domain/deploy-outputs.ts'

import { isNpmWorkflow, prepareRelease } from './deploy-job.ts'
import { assignedTarget, refuseUnexpectedImages } from './hetzner-job.ts'

// Runs inside the Release job before any OIDC credential is used (including Tailscale):
// proves this run targets the default branch and holds its live tip, verifies the
// committed declaration and trigger gate, and checks the artifact holds plain files.
export async function deployVerify(): Promise<void> {
	const workspace = requiredVariable('GITHUB_WORKSPACE')
	const event = readWorkflowEvent(isNpmWorkflow())
	const api = takeGitHub(event)
	dropRunIdentity()
	const { root, subject, artifact } = await prepareRelease(
		api,
		event,
		workspace,
		() => 'plain',
	)
	const { deployable, declaration } = subject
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
