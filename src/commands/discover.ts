import { join } from 'node:path'

import { readCheckout } from '../adapters/checkout.ts'
import { optionalVariable, requiredVariable } from '../adapters/environment.ts'
import {
	confinedRepoDirectory,
	confinedRepoFile,
	hasFile,
	readJsonFile,
	readManifest,
} from '../adapters/files.ts'
import { hasChangesIn, mergeBase, revisionAt } from '../adapters/git.ts'
import { writeOutputs, writeSummary } from '../adapters/github.ts'
import { listWorkspace } from '../adapters/pnpm.ts'
import { programRoot } from '../adapters/relocation.ts'
import { ROOT_DIRECTORY } from '../domain/directory.ts'
import { MANIFEST_FILE, manifestFile } from '../domain/manifest.ts'
import { NOTHING_TO_CHECK, outputsFor } from '../domain/outputs.ts'
import { planFor, repoChecksPlanFor } from '../domain/plan.ts'
import { refusal } from '../domain/refusal.ts'
import {
	CARGO_LOCK_FILE,
	CARGO_MANIFEST_FILE,
	decodeRepoChecks,
	REPO_CHECKS_FILE,
} from '../domain/repo-checks.ts'
import {
	filterArguments,
	ROOT_FILES,
	selectAgainstBase,
	SINGLE_PACKAGE,
	WITHOUT_BASE,
} from '../domain/selection.ts'
import {
	NO_MANIFEST_SUMMARY,
	renderRepoChecksSummary,
	renderSummary,
} from '../domain/summary.ts'

import type { Package } from '../domain/plan.ts'
import type { RepoChecksConfig } from '../domain/repo-checks.ts'
import type { Selection } from '../domain/selection.ts'

const PULL_REQUEST = 'pull_request'

export async function discover(): Promise<void> {
	const project = requiredVariable('GITHUB_WORKSPACE')
	const hasPackageManifest = hasFile(join(project, MANIFEST_FILE))
	const hasRepoChecks = hasFile(join(project, REPO_CHECKS_FILE))
	if (hasPackageManifest && hasRepoChecks) {
		throw refusal(
			REPO_CHECKS_FILE,
			`${REPO_CHECKS_FILE} is only for repositories without a root ${MANIFEST_FILE}: declare checks in ${MANIFEST_FILE} or remove ${REPO_CHECKS_FILE}`,
		)
	}
	const isPullRequest = optionalVariable('GITHUB_EVENT_NAME') === PULL_REQUEST
	if (!hasPackageManifest) {
		if (!hasRepoChecks) {
			writeOutputs(NOTHING_TO_CHECK)
			writeSummary(NO_MANIFEST_SUMMARY)
			return
		}
		await discoverRepoChecks(project, isPullRequest)
		return
	}
	const { manifest, toolchain, executor } = readCheckout(project)
	const selection =
		executor === 'single'
			? SINGLE_PACKAGE
			: await workspaceSelection(project, isPullRequest)
	const root = {
		name: manifest.name ?? '',
		directory: ROOT_DIRECTORY,
		scripts: manifest.scripts,
	}
	const packages =
		executor === 'single'
			? [root]
			: await workspacePackages(project, selection, toolchain.pnpmVersion)
	const plan = planFor(root, packages, executor)
	writeOutputs(outputsFor(toolchain, plan))
	writeSummary(
		renderSummary({
			selection,
			executor,
			root,
			packages,
			merge: plan.merge.map(check => check.name),
			isPullRequest,
			programRevision: await revisionAt(programRoot()),
		}),
	)
}

function validateRepoCheckTargets(
	project: string,
	config: RepoChecksConfig,
): void {
	if (config.cargo) {
		confinedRepoFile(project, CARGO_MANIFEST_FILE, CARGO_MANIFEST_FILE)
		confinedRepoFile(project, CARGO_LOCK_FILE, CARGO_LOCK_FILE)
	}
	if (config.bend) {
		confinedRepoFile(project, config.bend.script, REPO_CHECKS_FILE)
	}
	for (const directory of config.python?.unittest ?? []) {
		confinedRepoDirectory(project, directory, REPO_CHECKS_FILE)
	}
	for (const file of config.shellcheck?.files ?? []) {
		confinedRepoFile(project, file, REPO_CHECKS_FILE)
	}
}

async function discoverRepoChecks(
	project: string,
	isPullRequest: boolean,
): Promise<void> {
	const config = decodeRepoChecks(
		readJsonFile(
			confinedRepoFile(project, REPO_CHECKS_FILE, REPO_CHECKS_FILE),
			REPO_CHECKS_FILE,
		),
		REPO_CHECKS_FILE,
	)
	validateRepoCheckTargets(project, config)
	const plan = repoChecksPlanFor(config)
	writeOutputs(outputsFor(undefined, plan))
	writeSummary(
		renderRepoChecksSummary({
			plan,
			isPullRequest,
			programRevision: await revisionAt(programRoot()),
		}),
	)
}

async function workspaceSelection(
	project: string,
	isPullRequest: boolean,
): Promise<Selection> {
	if (!isPullRequest) return WITHOUT_BASE
	const base = await mergeBase(requiredVariable('GITHUB_BASE_REF'), project)
	return selectAgainstBase(
		base,
		await hasChangesIn(base, ROOT_FILES, project),
	)
}

async function workspacePackages(
	project: string,
	selection: Selection,
	pnpmVersion: string,
): Promise<readonly Package[]> {
	const listing = await listWorkspace(
		project,
		pnpmVersion,
		filterArguments(selection),
	)
	const members = listing.filter(
		member => member.directory !== ROOT_DIRECTORY,
	)
	return members.map(member => ({
		name: member.name,
		directory: member.directory,
		scripts: readManifest(project, manifestFile(member.directory)).scripts,
	}))
}
