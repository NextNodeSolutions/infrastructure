import { basename, posix, resolve } from 'node:path'
import { text } from 'node:stream/consumers'

import { parseJson } from '../adapters/files.ts'
import { fileAt, filesAt, originUrl, revisionAt } from '../adapters/git.ts'
import {
	configureGitHubEnvironment,
	readGitHubRepository,
	verifyActionsSettings,
	verifyMainOnlyEnvironment,
} from '../adapters/github-environments.ts'
import { subjectsFrom } from '../adapters/subject-reader.ts'
import { say } from '../adapters/terminal.ts'
import { vaultHostnameDigest } from '../adapters/vault.ts'
import { NEXTNODE_FILE } from '../domain/declaration.ts'
import {
	DEPLOY_CALLER,
	PR_CALLER,
	PR_WORKFLOW_PATH,
} from '../domain/deploy-caller.ts'
import { refuseSharedNames } from '../domain/deployable.ts'
import { environmentSetupPlan } from '../domain/environment.ts'
import {
	declaresWorkspacePackages,
	WORKSPACE_FILE,
} from '../domain/executor.ts'
import { isExternalOwner } from '../domain/external-repository.ts'
import {
	identityVariables,
	renderExternalSetup,
	repoVariables,
} from '../domain/external-setup.ts'
import { decodeManifest, MANIFEST_FILE } from '../domain/manifest.ts'
import { githubRepository } from '../domain/npm-setup.ts'
import {
	DEPLOY_BRANCH,
	DEPLOY_WORKFLOW_PATH,
	normalizeVaultEndpoint,
} from '../domain/platform.ts'
import { readToolchain } from '../domain/toolchain.ts'

import type { ExternalWorker } from '../domain/external-repository.ts'
import type { ExternalSetup } from '../domain/external-setup.ts'
import type { Subject } from '../domain/subject.ts'

function worker(
	subject: Subject,
): ExternalWorker & { readonly name: string; readonly hasAppVault: boolean } {
	const { deployable, declaration } = subject
	const { environment } = deployable
	if (declaration.kind !== 'worker' || !environment)
		throw new Error(
			'External release setup expects only Worker declarations',
		)
	if (environment !== 'dev' && !declaration.approval)
		throw new Error(
			`${deployable.name}: keep approval enabled for external staging and production`,
		)
	return {
		name: deployable.name,
		environment,
		domain: declaration.domain,
		hasAppVault: declaration.secrets.length > 0,
	}
}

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
): Promise<readonly Subject[]> {
	const commit = await revisionAt(project)
	const read = (file: string): Promise<string> =>
		fileAt(commit, file, project)
	if ((await read(DEPLOY_WORKFLOW_PATH)) !== DEPLOY_CALLER) {
		throw new Error(
			`${DEPLOY_WORKFLOW_PATH} must match pnpm --silent setup-external --print-deploy`,
		)
	}
	if ((await read(PR_WORKFLOW_PATH)) !== PR_CALLER) {
		throw new Error(
			`${PR_WORKFLOW_PATH} must match pnpm --silent setup-external --print-pr`,
		)
	}
	readToolchain(
		decodeManifest(
			parseJson(await read(MANIFEST_FILE), MANIFEST_FILE),
			MANIFEST_FILE,
		),
	)
	const paths = await filesAt(commit, project)
	const isWorkspace =
		paths.includes(WORKSPACE_FILE) &&
		declaresWorkspacePackages(await read(WORKSPACE_FILE))
	const directories = committedDirectories(paths, isWorkspace)
	const subjects = (
		await Promise.all(
			directories.map(directory =>
				subjectsFrom(basename(repository), directory, read),
			),
		)
	).flat()
	if (!subjects.length)
		throw new Error(
			`${repository}: commit a Worker declaration before onboarding`,
		)
	refuseSharedNames(subjects.map(subject => subject.deployable))
	return subjects
}

const USAGE = 'usage: pnpm setup-external <checkout> [--configure | --verify]'
type SetupMode = '--configure' | '--verify'

async function externalSetup(argument: string): Promise<ExternalSetup> {
	const project = resolve(argument)
	const repository = githubRepository(await originUrl(project))
	if (!isExternalOwner(repository.split('/')[0] ?? ''))
		throw new Error('Organization repositories use pnpm setup-environments')
	const subjects = await checkedSubjects(project, repository)
	const workers = subjects.map(worker)
	const metadata = await readGitHubRepository(repository)
	if (
		metadata.name.toLowerCase() !== repository.toLowerCase() ||
		metadata.defaultBranch !== DEPLOY_BRANCH
	) {
		throw new Error(
			`${repository}: origin must match the canonical repository and its default branch must be ${DEPLOY_BRANCH}`,
		)
	}
	return {
		repository: metadata.name,
		id: metadata.id,
		ownerId: metadata.ownerId,
		workers: Object.fromEntries(
			workers.map(({ name, environment, domain }) => [
				name,
				{ environment, domain },
			]),
		),
		environments: environmentSetupPlan(workers).map(
			({ environment, githubEnvironment }) => ({
				environment,
				githubEnvironment,
				hasAppVault: workers.some(
					workerTarget =>
						workerTarget.environment === environment &&
						workerTarget.hasAppVault,
				),
			}),
		),
	}
}

async function applySetup(
	setup: ExternalSetup,
	mode: SetupMode,
): Promise<void> {
	const { repository, environments } = setup
	await Promise.all(
		environments.map(async ({ githubEnvironment, hasAppVault }) => {
			if (mode === '--configure')
				await configureGitHubEnvironment(repository, githubEnvironment)
			await verifyMainOnlyEnvironment(repository, githubEnvironment)
			if (mode === '--verify')
				await verifyActionsSettings(
					repository,
					identityVariables(hasAppVault),
					githubEnvironment,
				)
		}),
	)
	if (mode === '--verify') {
		await verifyActionsSettings(repository, repoVariables(environments))
		say([
			'Verified GitHub environment branch policies and Actions settings.',
		])
	}
}

export async function setupExternal([
	argument,
	mode,
	...extra
]: readonly string[]): Promise<void> {
	if (
		!argument ||
		extra.length ||
		(mode && mode !== '--configure' && mode !== '--verify')
	)
		throw new Error(USAGE)
	if (!mode) {
		switch (argument) {
			case '--print-deploy':
				process.stdout.write(DEPLOY_CALLER)
				return
			case '--print-pr':
				process.stdout.write(PR_CALLER)
				return
			case '--vault-pin':
				say([
					vaultHostnameDigest(
						normalizeVaultEndpoint(await text(process.stdin))
							.hostname,
					),
				])
				return
		}
	}
	if (argument.startsWith('-')) throw new Error(USAGE)
	const setup = await externalSetup(argument)
	say(renderExternalSetup(setup))
	if (mode === '--configure' || mode === '--verify')
		await applySetup(setup, mode)
}
