import { basename, posix, resolve } from 'node:path'

import { parseJson } from '../adapters/files.ts'
import { fileAt, filesAt, originUrl, revisionAt } from '../adapters/git.ts'
import {
	configureGitHubEnvironment,
	readGitHubRepository,
	verifyMainOnlyEnvironment,
} from '../adapters/github-environments.ts'
import { subjectsFrom } from '../adapters/subject-reader.ts'
import { say } from '../adapters/terminal.ts'
import { NEXTNODE_FILE } from '../domain/declaration.ts'
import {
	EXTERNAL_CALLER,
	EXTERNAL_WORKFLOW_PATH,
} from '../domain/deploy-caller.ts'
import { refuseSharedNames } from '../domain/deployable.ts'
import { environmentSetupPlan } from '../domain/environment.ts'
import {
	declaresWorkspacePackages,
	WORKSPACE_FILE,
} from '../domain/executor.ts'
import { renderExternalSetup } from '../domain/external-setup.ts'
import { VPS_ASSIGNMENTS_FILE } from '../domain/hetzner-assignment.ts'
import { decodeManifest, MANIFEST_FILE } from '../domain/manifest.ts'
import { githubRepository } from '../domain/npm-setup.ts'
import { DEPLOY_BRANCH, isExternalOwner } from '../domain/platform.ts'
import { readToolchain } from '../domain/toolchain.ts'

import { assignedTarget } from './hetzner-job.ts'

import type { Subject } from '../domain/subject.ts'

function committedDirectories(
	paths: readonly string[],
	isWorkspace: boolean,
): readonly string[] {
	if (!isWorkspace) return paths.includes(NEXTNODE_FILE) ? ['.'] : []
	if (paths.includes(NEXTNODE_FILE))
		throw new Error(
			`${NEXTNODE_FILE}: workspace deployables declare in their own packages`,
		)
	return paths
		.filter(path => posix.basename(path) === NEXTNODE_FILE)
		.map(path => posix.dirname(path))
}

async function checkedSubjects(
	project: string,
	repository: string,
	repositoryId: string,
): Promise<readonly Subject[]> {
	const commit = await revisionAt(project)
	const read = (file: string): Promise<string> =>
		fileAt(commit, file, project)
	const paths = await filesAt(commit, project)
	if (
		!paths.includes(EXTERNAL_WORKFLOW_PATH) ||
		(await read(EXTERNAL_WORKFLOW_PATH)) !== EXTERNAL_CALLER
	) {
		throw new Error(
			`${EXTERNAL_WORKFLOW_PATH} must match pnpm --silent setup-external --print-workflow`,
		)
	}
	readToolchain(
		decodeManifest(
			parseJson(await read(MANIFEST_FILE), MANIFEST_FILE),
			MANIFEST_FILE,
		),
	)
	const isWorkspace =
		paths.includes(WORKSPACE_FILE) &&
		declaresWorkspacePackages(await read(WORKSPACE_FILE))
	const subjects = (
		await Promise.all(
			committedDirectories(paths, isWorkspace).map(directory =>
				subjectsFrom(basename(repository), directory, read),
			),
		)
	).flat()
	if (!subjects.length)
		throw new Error(
			`${repository}: commit a deployable declaration before onboarding`,
		)
	refuseSharedNames(subjects.map(subject => subject.deployable))
	await verifyAssignments(read, repository, repositoryId, subjects)
	return subjects
}

async function verifyAssignments(
	read: (file: string) => Promise<string>,
	repository: string,
	repositoryId: string,
	subjects: readonly Subject[],
): Promise<void> {
	const targets = subjects.filter(
		subject => subject.declaration.kind === 'hetzner',
	)
	if (!targets.length) return
	const [owner = ''] = repository.split('/')
	const assignments = parseJson(
		await read(VPS_ASSIGNMENTS_FILE),
		VPS_ASSIGNMENTS_FILE,
	)
	for (const { deployable, declaration } of targets) {
		if (declaration.kind === 'hetzner')
			assignedTarget(
				assignments,
				{ owner, repositoryId },
				deployable,
				declaration,
			)
	}
}

const USAGE =
	'usage: pnpm setup-external --print-workflow | <checkout> [--configure | --verify]'

export async function setupExternal([
	argument,
	mode,
	...extra
]: readonly string[]): Promise<void> {
	if (argument === '--print-workflow' && !mode && !extra.length) {
		process.stdout.write(EXTERNAL_CALLER)
		return
	}
	if (
		!argument ||
		argument.startsWith('-') ||
		extra.length ||
		(mode && mode !== '--configure' && mode !== '--verify')
	)
		throw new Error(USAGE)
	const project = resolve(argument)
	const repository = githubRepository(await originUrl(project))
	if (!isExternalOwner(repository.split('/')[0] ?? ''))
		throw new Error('Organization repositories use pnpm setup-environments')
	const metadata = await readGitHubRepository(repository)
	if (
		metadata.name.toLowerCase() !== repository.toLowerCase() ||
		metadata.defaultBranch !== DEPLOY_BRANCH
	) {
		throw new Error(
			`${repository}: origin must match the canonical repository and its default branch must be ${DEPLOY_BRANCH}`,
		)
	}
	const subjects = await checkedSubjects(project, metadata.name, metadata.id)
	const environments = environmentSetupPlan(
		subjects.map(({ deployable }) => deployable),
	)
	say(renderExternalSetup(metadata, environments, subjects))
	if (!mode) return
	await Promise.all(
		environments.map(async ({ githubEnvironment }) => {
			if (mode === '--configure')
				await configureGitHubEnvironment(repository, githubEnvironment)
			await verifyMainOnlyEnvironment(repository, githubEnvironment)
		}),
	)
	say(['Verified GitHub environment branch policies.'])
}
