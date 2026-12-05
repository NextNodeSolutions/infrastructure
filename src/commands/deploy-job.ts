import { join } from 'node:path'

import {
	jsonVariable,
	optionalVariable,
	requiredVariable,
} from '../adapters/environment.ts'
import { fileHasLine } from '../adapters/files.ts'
import { branchTip } from '../adapters/github-api.ts'
import { writeSummary } from '../adapters/github.ts'
import { short } from '../domain/deploy-selection.ts'
import { renderFailure } from '../domain/deploy-summary.ts'
import { decodeDeployEntry } from '../domain/deployable.ts'
import { DEPLOY_WORKFLOW_PATH, NPM_WORKFLOW } from '../domain/platform.ts'

import type { GitHub } from '../adapters/github-api.ts'
import type { RunIdentity } from '../adapters/run-identity.ts'
import type { DeployEntry } from '../domain/deployable.ts'
import type { PullRequestEvent } from '../domain/occasion.ts'
import type { RawVaultConfig } from '../domain/platform.ts'

const DEPLOYABLE = 'DEPLOYABLE'
const ARTIFACT_DIRECTORY = 'ARTIFACT'

export type ReleaseContext = {
	readonly event: PullRequestEvent
	readonly root: string
	readonly artifact: string
	readonly identity: RunIdentity
	readonly vault: RawVaultConfig
}

export type ReleaseTarget = {
	readonly name: string
	readonly commit: string
}

export function hasNpmCaller(project: string): boolean {
	return fileHasLine(
		join(project, DEPLOY_WORKFLOW_PATH),
		`uses: ${NPM_WORKFLOW}`,
	)
}

export function isNpmWorkflow(): boolean {
	return optionalVariable('DEPLOY_KIND') === 'package'
}

export function requestedDeployable(): DeployEntry {
	const requested = decodeDeployEntry(jsonVariable(DEPLOYABLE), DEPLOYABLE)
	if (isNpmWorkflow() && requested.kind !== 'package') {
		throw new Error(
			`${requested.name}: the npm workflow only publishes packages`,
		)
	}
	return requested
}

// Where the build leaves the files a release uploads, inside the job's workspace.
export function artifactDirectory(workspace: string): string {
	return join(workspace, requiredVariable(ARTIFACT_DIRECTORY))
}

export async function refuseStale(
	api: GitHub,
	{ name, commit }: ReleaseTarget,
	branch: string,
): Promise<void> {
	const { commit: current } = await branchTip(api, branch)
	if (current === commit) return
	const cause = `${name}: this run holds ${short(commit)}, but ${branch} now holds ${short(current)}. Run the latest deployment instead; this run releases nothing`
	writeSummary(renderFailure('release', name, cause))
	throw new Error(cause)
}
