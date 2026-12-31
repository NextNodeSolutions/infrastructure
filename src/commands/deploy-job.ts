import { join } from 'node:path'

import { refuseAnythingButFiles } from '../adapters/artifact-files.ts'
import {
	jsonVariable,
	optionalVariable,
	requiredVariable,
} from '../adapters/environment.ts'
import { fileHasLine } from '../adapters/files.ts'
import { branchTip, readFileAt } from '../adapters/github-api.ts'
import { writeSummary } from '../adapters/github.ts'
import { installDependencies } from '../adapters/program-install.ts'
import { programRoot } from '../adapters/relocation.ts'
import { callerState, deployCaller } from '../domain/deploy-caller.ts'
import { publishesToNpm } from '../domain/deploy-commands.ts'
import { short } from '../domain/deploy-selection.ts'
import { renderFailure } from '../domain/deploy-summary.ts'
import { decodeDeployEntry } from '../domain/deployable.ts'
import { decodeDeployEnvironment } from '../domain/environment.ts'
import {
	refuseUnlessDeploying,
	refuseUnlessGatePermits,
} from '../domain/occasion.ts'
import {
	DEPLOY_BRANCH,
	isExternalOwner,
	NPM_WORKFLOW,
	RELEASE_ENVIRONMENT_VARIABLE,
} from '../domain/platform.ts'

import { committedSubject } from './release-subject.ts'

import type { GitHub } from '../adapters/github-api.ts'
import type { ReleaseCredentials } from '../adapters/github-release-secrets.ts'
import type { RunIdentity } from '../adapters/run-identity.ts'
import type { InstallProfile } from '../domain/deploy-commands.ts'
import type { DeployEntry } from '../domain/deployable.ts'
import type { DeployEvent } from '../domain/occasion.ts'
import type { Subject } from '../domain/subject.ts'
import type { CommittedSubject } from './release-subject.ts'

const DEPLOYABLE = 'DEPLOYABLE'
const ARTIFACT_DIRECTORY = 'ARTIFACT'

export type ReleaseContext = {
	readonly api: GitHub
	readonly event: DeployEvent
	readonly root: string
	readonly artifact: string
	readonly identity: RunIdentity
	readonly credentials: ReleaseCredentials
	readonly declaredHostnames: ReadonlySet<string>
}

export type DeployTarget = {
	readonly name: string
	readonly commit: string
}

export type PreparedRelease = {
	readonly root: string
	readonly target: DeployTarget
	readonly subject: CommittedSubject
	readonly artifact: string
	readonly refuseStaleRelease: () => Promise<void>
}

export function hasNpmCaller(project: string, owner: string): boolean {
	return fileHasLine(
		join(project, deployCaller(owner).path),
		`uses: ${NPM_WORKFLOW}`,
	)
}

export function isNpmWorkflow(): boolean {
	return optionalVariable('DEPLOY_KIND') === 'package'
}

export function requestedDeployable(): DeployEntry {
	const requested = decodeDeployEntry(jsonVariable(DEPLOYABLE), DEPLOYABLE)
	if (isNpmWorkflow() && !publishesToNpm(requested.kind)) {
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

async function refuseStale(
	api: GitHub,
	{ name, commit }: DeployTarget,
	branch: string,
): Promise<void> {
	const { commit: current } = await branchTip(api, branch)
	if (current === commit) return
	const cause = `${name}: this run holds ${short(commit)}, but ${branch} now holds ${short(current)}. Run the latest deployment instead; this run releases nothing`
	writeSummary(renderFailure('release', name, cause))
	throw new Error(cause)
}

// Callers scrub or take OIDC and vault variables before calling this shared preamble so
// no credential stays in process.env when dependencies are installed.
export async function prepareRelease(
	api: GitHub,
	event: DeployEvent,
	workspace: string,
	profileFor: (kind: Subject['declaration']['kind']) => InstallProfile,
): Promise<PreparedRelease> {
	refuseUnlessDeploying(event)
	const requested = requestedDeployable()
	if (!isNpmWorkflow()) {
		const rawEnvironment = requiredVariable(RELEASE_ENVIRONMENT_VARIABLE)
		const expectedEnvironment = decodeDeployEnvironment(
			rawEnvironment,
			RELEASE_ENVIRONMENT_VARIABLE,
		)
		if (requested.environment !== expectedEnvironment) {
			throw new Error(
				`${requested.name}: this release job targets ${expectedEnvironment}, not ${requested.environment ?? 'package'}`,
			)
		}
	}
	const root = programRoot()
	const target = { name: requested.name, commit: event.headSha }
	const refuseStaleRelease = (): Promise<void> =>
		refuseStale(api, target, event.defaultBranch)
	await refuseStaleRelease()
	await installDependencies(root, profileFor(requested.kind))
	const subject = await committedSubject(api, event, requested)
	refuseUnlessGatePermits(event, subject.deployable)
	if (isExternalOwner(event.owner)) {
		const { path, content } = deployCaller(event.owner)
		const state = callerState(
			await readFileAt(api, path, event.headSha),
			content,
		)
		if (
			event.defaultBranch !== DEPLOY_BRANCH ||
			optionalVariable('GITHUB_WORKFLOW_REF') !==
				`${event.owner}/${event.repository}/${path}@${event.ref}` ||
			state !== 'in place'
		) {
			throw new Error(
				`External releases require main and the canonical ${path}`,
			)
		}
	}
	const artifact = artifactDirectory(workspace)
	refuseAnythingButFiles(artifact)
	return { root, target, subject, artifact, refuseStaleRelease }
}
