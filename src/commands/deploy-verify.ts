import { requiredVariable } from '../adapters/environment.ts'
import { readPullRequestEvent } from '../adapters/event.ts'
import { takeGitHub } from '../adapters/github-api.ts'
import { writeOutputs } from '../adapters/github.ts'
import { dropRunIdentity } from '../adapters/run-identity.ts'
import { verifyOutputs } from '../domain/deploy-outputs.ts'

import { prepareRelease } from './deploy-job.ts'
import { assignedTarget, refuseUnexpectedImages } from './hetzner-job.ts'

// Runs inside the Release job before any OIDC credential is used (including Tailscale):
// proves this is the same-repo standing pull request at the live default-branch tip,
// verifies the committed declaration and checks the artifact contains only plain files.
export async function deployVerify(): Promise<void> {
	const workspace = requiredVariable('GITHUB_WORKSPACE')
	const event = readPullRequestEvent()
	const api = takeGitHub(event)
	dropRunIdentity()
	const { root, subject, artifact } = await prepareRelease(
		api,
		event,
		workspace,
		() => 'plain',
	)
	if (subject.declaration.kind === 'hetzner') {
		assignedTarget(
			root,
			event.repositoryId,
			subject.deployable,
			subject.declaration,
		)
		refuseUnexpectedImages(artifact, subject.declaration)
	}
	writeOutputs(verifyOutputs(root, subject.declaration.kind))
}
