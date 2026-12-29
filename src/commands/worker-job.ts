import { join } from 'node:path'

import { confinedPath, copyDirectory } from '../adapters/artifact-files.ts'
import { inspectRustWorker } from '../adapters/cargo-worker.ts'
import { inGroup } from '../adapters/github.ts'
import { runInOrder, stream } from '../adapters/processes.ts'
import {
	buildRustWorker,
	prepareRustWorkerToolchain,
} from '../adapters/worker-build.ts'
import { prepareWrangler } from '../adapters/wrangler.ts'
import { ARTIFACT, migrationsOf } from '../domain/artifact.ts'
import { hasBuildScript } from '../domain/checks.ts'
import { INSTALL } from '../domain/commands.ts'
import { bundle } from '../domain/deploy-commands.ts'
import { stagedWorker } from '../domain/deploy-summary.ts'
import { bundlingConfig } from '../domain/wrangler-config.ts'

import type { ToolEnvironment } from '../adapters/environment.ts'
import type { Command } from '../domain/commands.ts'
import type { WorkerDeclaration } from '../domain/declaration.ts'
import type { Fact } from '../domain/deploy-summary.ts'
import type { DeployEntry } from '../domain/deployable.ts'

type WorkerBuild = {
	readonly project: string
	readonly entry: DeployEntry
	readonly declaration: WorkerDeclaration
	readonly scripts: readonly string[]
	readonly commands: readonly Command[]
	readonly environment: ToolEnvironment
}

export type WorkerStaging = {
	readonly programRoot: string
	readonly name: string
	readonly directory: string
	readonly file: string
	readonly staged: string
}

export async function buildWorkerProject({
	project,
	entry,
	declaration,
	scripts,
	commands,
	environment,
}: WorkerBuild): Promise<void> {
	const rustWorker = declaration.main
		? await inspectRustWorker(project, entry.directory)
		: undefined
	await inGroup('Install dependencies', () => stream(INSTALL, project))
	if (!rustWorker) return runInOrder(commands, project, environment)
	const crateDirectory = join(project, entry.directory)
	const toolchain = await prepareRustWorkerToolchain(
		crateDirectory,
		rustWorker,
		environment,
	)
	if (!hasBuildScript(scripts))
		return buildRustWorker(crateDirectory, toolchain)
	await runInOrder(commands, project, toolchain.environment)
}

// Wrangler bundles without uploading: the release uploads these files as they are, so
// the code that serves is the code this job built.
async function bundleWorker(
	staging: WorkerStaging,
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

export async function stageWorker(
	staging: WorkerStaging,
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
