import { decoder } from './decode.ts'
import { fileIn, ROOT_DIRECTORY } from './directory.ts'
import { CARGO_LOCK_FILE, CARGO_MANIFEST_FILE } from './repo-checks.ts'

import type { Command } from './commands.ts'

const WORKSPACE_CARGO_FILES = [CARGO_MANIFEST_FILE, CARGO_LOCK_FILE] as const

const TOOLCHAIN_FILES = [
	'rust-toolchain',
	'rust-toolchain.toml',
	'.cargo/config',
	'.cargo/config.toml',
] as const

export type CargoMetadataGraph = {
	readonly workspaceRoot: string
	readonly hasWorkerDependency: boolean
	readonly directories: readonly string[]
	readonly unlistedDirectories: readonly string[]
}

function normalizePosix(path: string): string {
	return path.length > 1 ? path.replace(/\/+$/, '') : path
}

function parentDirectory(path: string): string {
	const normalized = normalizePosix(path)
	const slash = normalized.lastIndexOf('/')
	if (slash < 0) return ROOT_DIRECTORY
	return slash === 0 ? '/' : normalized.slice(0, slash)
}

function collectReachable(
	start: string,
	edges: ReadonlyMap<string, readonly string[]>,
): readonly string[] {
	const visited = new Set<string>([start])
	for (const current of visited) {
		for (const next of edges.get(current) ?? []) visited.add(next)
	}
	return [...visited]
}

export function cargoDependencyDirectories(
	parsed: unknown,
	targetManifestPath: string,
): CargoMetadataGraph {
	const decode = decoder(message => new Error(`cargo metadata: ${message}`))
	const root = decode.record(parsed, 'metadata')
	const workspaceRoot = normalizePosix(decode.string(root, 'workspace_root'))
	const target = normalizePosix(targetManifestPath)
	const edges = new Map<string, readonly string[]>()
	let targetDirectory: string | undefined
	let hasWorkerDependency = false
	for (const pkg of decode.records(root, 'packages')) {
		const manifestPath = normalizePosix(decode.string(pkg, 'manifest_path'))
		const directory = parentDirectory(manifestPath)
		const dependencies = decode.records(pkg, 'dependencies')
		if (manifestPath === target) {
			targetDirectory = directory
			hasWorkerDependency = dependencies.some(
				dependency =>
					dependency.kind === null && dependency.name === 'worker',
			)
		}
		const pathDeps = dependencies.flatMap(dependency => {
			if (
				dependency.kind === 'dev' ||
				!('path' in dependency) ||
				dependency.path === null
			)
				return []
			return [normalizePosix(decode.string(dependency, 'path'))]
		})
		edges.set(directory, pathDeps)
	}
	if (!targetDirectory) {
		throw new Error(
			`cargo metadata: package for ${targetManifestPath} was not listed`,
		)
	}
	const directories = collectReachable(targetDirectory, edges)
	return {
		workspaceRoot,
		hasWorkerDependency,
		directories,
		unlistedDirectories: directories.filter(
			directory => !edges.has(directory),
		),
	}
}

export function rustWorkerInputPaths(
	workspaceRoot: string,
	crateDirectory: string,
	dependencyDirectories: readonly string[],
): readonly string[] {
	const inputPaths = new Set(dependencyDirectories)
	for (const file of WORKSPACE_CARGO_FILES)
		inputPaths.add(fileIn(workspaceRoot, file))
	const toolchainDirectories = new Set([workspaceRoot, ROOT_DIRECTORY])
	let directory = parentDirectory(crateDirectory)
	while (directory !== ROOT_DIRECTORY) {
		toolchainDirectories.add(directory)
		directory = parentDirectory(directory)
	}
	for (const parent of toolchainDirectories) {
		for (const file of TOOLCHAIN_FILES) inputPaths.add(fileIn(parent, file))
	}
	return [...inputPaths]
}

export function cargoMetadataCommand(manifestPath: string): Command {
	return {
		program: 'cargo',
		args: [
			'metadata',
			'--format-version',
			'1',
			'--no-deps',
			'--offline',
			'--manifest-path',
			manifestPath,
		],
	}
}
