import { refuseAnythingButFiles } from '../adapters/artifact-files.ts'
import { requiredVariable } from '../adapters/environment.ts'
import { readPullRequestEvent } from '../adapters/event.ts'
import { takeGitHub } from '../adapters/github-api.ts'
import { writeOutputs } from '../adapters/github.ts'
import { installDependencies } from '../adapters/program-install.ts'
import { programRoot } from '../adapters/relocation.ts'
import { dropRunIdentity } from '../adapters/run-identity.ts'
import { verifyOutputs } from '../domain/deploy-outputs.ts'
import { refuseUnlessStanding } from '../domain/occasion.ts'

import {
	artifactDirectory,
	refuseStale,
	requestedDeployable,
} from './deploy-job.ts'
import { assignedTarget, refuseUnexpectedImages } from './hetzner-job.ts'
import { committedSubject } from './release-subject.ts'

// Runs inside the Release job before any OIDC credential is used (including Tailscale):
// proves this is the same-repo standing pull request at the live default-branch tip,
// verifies the committed declaration and checks the artifact contains only plain files.
export async function deployVerify(): Promise<void> {
	const workspace = requiredVariable('GITHUB_WORKSPACE')
	const event = readPullRequestEvent()
	const api = takeGitHub(event)
	dropRunIdentity()
	refuseUnlessStanding(event)
	const requested = requestedDeployable()
	const root = programRoot()
	await refuseStale(
		api,
		{ name: requested.name, commit: event.headSha },
		event.defaultBranch,
	)
	await installDependencies(root, 'plain')
	const subject = await committedSubject(api, event, requested)
	const artifact = artifactDirectory(workspace)
	refuseAnythingButFiles(artifact)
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
