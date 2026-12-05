import { refuseAnythingButFiles } from '../adapters/artifact-files.ts'
import { currentRun, requiredVariable } from '../adapters/environment.ts'
import { readPullRequestEvent } from '../adapters/event.ts'
import { takeGitHub } from '../adapters/github-api.ts'
import { isRequiredDeploy } from '../adapters/github-release-proof.ts'
import { writeOutputs } from '../adapters/github.ts'
import { installDependencies } from '../adapters/program-install.ts'
import { programRoot } from '../adapters/relocation.ts'
import { dropRunIdentity } from '../adapters/run-identity.ts'
import { installProfileOf } from '../domain/deploy-commands.ts'
import { verifyOutputs } from '../domain/deploy-outputs.ts'
import { refuseUnlessStanding } from '../domain/occasion.ts'

import {
	artifactDirectory,
	refuseStale,
	requestedDeployable,
} from './deploy-job.ts'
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
	await installDependencies(root, installProfileOf(requested.kind))
	const subject = await committedSubject(api, event, requested)
	if (
		subject.declaration.kind === 'worker' &&
		!(await isRequiredDeploy(api, currentRun().runId))
	) {
		throw new Error('Workers deploy through the organization ruleset')
	}
	refuseAnythingButFiles(artifactDirectory(workspace))
	writeOutputs(verifyOutputs(root, subject.declaration.kind))
}
