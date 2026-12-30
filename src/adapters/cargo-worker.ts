import { lstatSync, readFileSync, realpathSync } from 'node:fs'
import { dirname, isAbsolute, join, relative, sep } from 'node:path'

import {
	cargoDependencyDirectories,
	cargoMetadataCommand,
	rustWorkerInputPaths,
} from '../domain/cargo-graph.ts'
import { fileIn, ROOT_DIRECTORY } from '../domain/directory.ts'
import { refusal } from '../domain/refusal.ts'
import { CARGO_LOCK_FILE, CARGO_MANIFEST_FILE } from '../domain/repo-checks.ts'
import {
	decodeRustWorkerCrate,
	workerBuildReleaseFor,
	workerVersionFromLock,
} from '../domain/worker-build.ts'

import { confinedRepoFile, parseJson } from './files.ts'
import { capture } from './processes.ts'
import { parseToml } from './toml.ts'

import type { CargoMetadataGraph } from '../domain/cargo-graph.ts'
import type { WorkerBuildRelease } from '../domain/worker-build.ts'

export type RustWorker = {
	readonly release: WorkerBuildRelease
	readonly inputPaths: readonly string[]
	readonly lockFile: string
}

function repoRelativePath(
	projectRoot: string,
	path: string,
	file: string,
): string {
	const rel = relative(projectRoot, path)
	if (isAbsolute(rel) || rel === '..' || rel.startsWith(`..${sep}`)) {
		throw refusal(
			file,
			`${path} resolves outside the repository. Keep Cargo workspace crates inside the repository`,
		)
	}
	return rel.split(sep).join('/') || ROOT_DIRECTORY
}

async function readCargoGraph(
	manifestPath: string,
	manifestFile: string,
): Promise<CargoMetadataGraph> {
	try {
		const output = await capture(
			cargoMetadataCommand(manifestPath),
			dirname(manifestPath),
		)
		return cargoDependencyDirectories(
			parseJson(output, manifestFile),
			manifestPath,
		)
	} catch (failure: unknown) {
		const reason =
			failure instanceof Error ? failure.message : String(failure)
		throw refusal(manifestFile, `cargo metadata failed: ${reason}`)
	}
}

// Without registry resolution Cargo lists workspace members, so a path crate outside that list needs its own metadata.
async function readDependencyPaths(
	projectRoot: string,
	graph: CargoMetadataGraph,
	manifestFile: string,
): Promise<readonly string[]> {
	const paths = new Set<string>()
	const visited = new Set<string>()
	const collect = async (metadata: CargoMetadataGraph): Promise<void> => {
		const root = repoRelativePath(
			projectRoot,
			realpathSync(metadata.workspaceRoot),
			manifestFile,
		)
		paths.add(fileIn(root, CARGO_MANIFEST_FILE))
		for (const directory of metadata.directories) {
			paths.add(repoRelativePath(projectRoot, directory, manifestFile))
			paths.add(
				repoRelativePath(
					projectRoot,
					realpathSync(directory),
					manifestFile,
				),
			)
		}
		await Promise.all(
			metadata.unlistedDirectories.map(async directory => {
				const canonical = realpathSync(directory)
				if (visited.has(canonical)) return
				visited.add(canonical)
				const file = fileIn(
					repoRelativePath(projectRoot, canonical, manifestFile),
					CARGO_MANIFEST_FILE,
				)
				const path = realpathSync(
					confinedRepoFile(projectRoot, file, manifestFile),
				)
				await collect(await readCargoGraph(path, file))
			}),
		)
	}
	await collect(graph)
	return [...paths]
}

type LockedReleaseLookup = {
	readonly projectRoot: string
	readonly lockFile: string
	readonly crateName: string
	readonly manifestFile: string
}

async function readLockedRelease({
	projectRoot,
	lockFile,
	crateName,
	manifestFile,
}: LockedReleaseLookup): Promise<WorkerBuildRelease> {
	if (!lstatSync(join(projectRoot, lockFile), { throwIfNoEntry: false })) {
		throw refusal(
			manifestFile,
			`a Rust Worker requires ${lockFile} to be committed at its Cargo workspace root`,
		)
	}
	const lockPath = confinedRepoFile(projectRoot, lockFile, lockFile)
	const parsedLock = await parseToml(readFileSync(lockPath, 'utf8'), lockFile)
	return workerBuildReleaseFor(
		workerVersionFromLock(parsedLock, crateName, lockFile),
		lockFile,
	)
}

export async function inspectRustWorker(
	project: string,
	directory: string,
): Promise<RustWorker | undefined> {
	const manifestFile = fileIn(directory, CARGO_MANIFEST_FILE)
	if (!lstatSync(join(project, manifestFile), { throwIfNoEntry: false }))
		return undefined
	const projectRoot = realpathSync(project)
	const manifestPath = realpathSync(
		confinedRepoFile(projectRoot, manifestFile, manifestFile),
	)
	const crate = decodeRustWorkerCrate(
		await parseToml(readFileSync(manifestPath, 'utf8'), manifestFile),
	)
	if (!crate) return undefined
	const graph = await readCargoGraph(manifestPath, manifestFile)
	if (!graph.hasWorkerDependency) return undefined
	const workspaceRoot = repoRelativePath(
		projectRoot,
		realpathSync(graph.workspaceRoot),
		manifestFile,
	)
	const lockFile = fileIn(workspaceRoot, CARGO_LOCK_FILE)
	const release = await readLockedRelease({
		projectRoot,
		lockFile,
		crateName: crate.packageName,
		manifestFile,
	})
	return {
		release,
		lockFile,
		inputPaths: rustWorkerInputPaths(workspaceRoot, directory, [
			directory,
			...(await readDependencyPaths(projectRoot, graph, manifestFile)),
			repoRelativePath(
				projectRoot,
				realpathSync(join(projectRoot, lockFile)),
				lockFile,
			),
		]),
	}
}
