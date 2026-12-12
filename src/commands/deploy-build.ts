import { basename, join } from 'node:path'

import {
	confinedPath,
	copyDirectory,
	emptyDirectory,
	moveDirectory,
	packedTarball,
	scratchDirectory,
} from '../adapters/artifact-files.ts'
import { readSubjectFor, readSubjects } from '../adapters/checkout.ts'
import { buildEnvironment, requiredVariable } from '../adapters/environment.ts'
import { readWorkflowEvent } from '../adapters/event.ts'
import { inGroup, writeSummary } from '../adapters/github.ts'
import { runInOrder, stream } from '../adapters/processes.ts'
import { installDependencies } from '../adapters/program-install.ts'
import { programRoot } from '../adapters/relocation.ts'
import { prepareWrangler } from '../adapters/wrangler.ts'
import { ARTIFACT, imageArchive, migrationsOf } from '../domain/artifact.ts'
import { INSTALL } from '../domain/commands.ts'
import {
	buildImage,
	bundle,
	deployableBuild,
	installProfileOf,
	pack,
} from '../domain/deploy-commands.ts'
import {
	renderBuilt,
	renderFailure,
	stagedWorker,
} from '../domain/deploy-summary.ts'
import { declarationFile } from '../domain/deployable.ts'
import { linksOf } from '../domain/links.ts'
import { causeOf } from '../domain/refusal.ts'
import { bundlingConfig } from '../domain/wrangler-config.ts'

import {
	artifactDirectory,
	isNpmWorkflow,
	requestedDeployable,
} from './deploy-job.ts'

import type {
	Declaration,
	HetznerDeclaration,
	WorkerDeclaration,
} from '../domain/declaration.ts'
import type { Fact } from '../domain/deploy-summary.ts'
import type { DeployEntry } from '../domain/deployable.ts'

type Staging = {
	readonly programRoot: string
	readonly name: string
	readonly directory: string
	readonly file: string
	readonly staged: string
}

// The job that runs the project's code: its install, its build, its bundling. It holds no
// credential, and what it leaves is plain files for the job that does.
export async function deployBuild(): Promise<void> {
	const entry = requestedDeployable()
	try {
		writeSummary(renderBuilt(entry.name, await buildAndStage(entry)))
	} catch (failure: unknown) {
		writeSummary(renderFailure('build', entry.name, causeOf(failure)))
		throw failure
	}
}

async function buildAndStage(entry: DeployEntry): Promise<readonly Fact[]> {
	const project = requiredVariable('GITHUB_WORKSPACE')
	const artifact = artifactDirectory(project)
	const root = programRoot()
	await installDependencies(root, installProfileOf(entry.kind, 'build'))
	const { repository } = readWorkflowEvent(isNpmWorkflow())
	const subject = await readSubjectFor(
		project,
		repository,
		entry.directory,
		entry.environment,
	)
	const readSiblingSubjects = (
		directory: string,
	): ReturnType<typeof readSubjects> =>
		readSubjects(project, repository, directory)
	await buildProject(project, entry, subject, readSiblingSubjects)
	const staging = {
		programRoot: root,
		name: entry.name,
		directory: join(project, entry.directory),
		file: declarationFile(entry.directory),
		staged: scratchDirectory('artifact'),
	}
	const staged = await stage(staging, subject.declaration)
	moveDirectory(staging.staged, artifact)
	return staged
}

async function buildProject(
	project: string,
	entry: DeployEntry,
	subject: Awaited<ReturnType<typeof readSubjectFor>>,
	readSiblingSubjects: (directory: string) => ReturnType<typeof readSubjects>,
): Promise<void> {
	const commands = deployableBuild(entry, subject.manifest.scripts)
	switch (subject.declaration.kind) {
		case 'worker': {
			const siblings = (
				await Promise.all(entry.siblings.map(readSiblingSubjects))
			).flat()
			const environment = buildEnvironment(
				linksOf([subject, ...siblings], entry.environment),
			)
			await inGroup('Install dependencies', () =>
				stream(INSTALL, project),
			)
			await runInOrder(commands, project, environment)
			break
		}
		case 'package':
			await inGroup('Install dependencies', () =>
				stream(INSTALL, project),
			)
			await runInOrder(commands, project)
			break
		case 'hetzner':
			break
		default:
			throw new Error('Unsupported deployable declaration')
	}
}

function stage(
	staging: Staging,
	declaration: Declaration,
): Promise<readonly Fact[]> {
	switch (declaration.kind) {
		case 'package':
			return stagePackage(staging)
		case 'worker':
			return stageWorker(staging, declaration)
		case 'hetzner':
			return stageImages(staging, declaration)
		default:
			throw new Error('Unsupported deployable declaration')
	}
}

async function stageImages(
	staging: Staging,
	{ services }: HetznerDeclaration,
): Promise<readonly Fact[]> {
	const { directory, file, staged } = staging
	emptyDirectory(join(staged, ARTIFACT.images))
	const commands = services.map(service =>
		buildImage(
			confinedPath(directory, service.context, file),
			confinedPath(directory, service.dockerfile, file),
			join(staged, imageArchive(service.name)),
		),
	)
	await inGroup('Build container images', () =>
		runInOrder(commands, directory),
	)
	return services.map(({ name }) => ['Container image', `\`${name}\``])
}

async function stagePackage(staging: Staging): Promise<readonly Fact[]> {
	const destination = emptyDirectory(join(staging.staged, ARTIFACT.package))
	await inGroup('Pack the package', () =>
		stream(pack(destination), staging.directory),
	)
	return [['Tarball', `\`${basename(packedTarball(destination))}\``]]
}

async function stageWorker(
	staging: Staging,
	declaration: WorkerDeclaration,
): Promise<readonly Fact[]> {
	const { directory, file, staged } = staging
	await bundleWorker(staging, declaration)
	if (declaration.assets) {
		copyDirectory(
			confinedPath(directory, declaration.assets.directory, file),
			join(staged, ARTIFACT.assets),
		)
	}
	declaration.databases.forEach(database => {
		if (!database.migrationsDirectory) return
		copyDirectory(
			confinedPath(directory, database.migrationsDirectory, file),
			join(staged, migrationsOf(database.binding)),
		)
	})
	return stagedWorker(declaration)
}

// Wrangler bundles without uploading: the release uploads these files as they are, so
// the code that serves is the code this job built.
async function bundleWorker(
	staging: Staging,
	declaration: WorkerDeclaration,
): Promise<void> {
	if (!declaration.main) return
	const wrangler = prepareWrangler(
		staging.programRoot,
		bundlingConfig(
			staging.name,
			declaration,
			confinedPath(staging.directory, declaration.main, staging.file),
		),
	)
	await inGroup('Bundle the Worker', () =>
		stream(
			bundle(
				wrangler.program,
				wrangler.config,
				join(staging.staged, ARTIFACT.bundle),
			),
			staging.directory,
			wrangler.environment,
		),
	)
}
