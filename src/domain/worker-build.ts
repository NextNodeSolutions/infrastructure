import { decoder } from './decode.ts'
import { refusal } from './refusal.ts'

import type { Command } from './commands.ts'
import type { Fields } from './decode.ts'

export const WASM_TARGET = 'wasm32-unknown-unknown'

// Supported worker crate compatibility lines and the pinned worker-build crate archive
// matching each line. worker-build enforces a semver match against the locked worker crate.
export const WORKER_BUILD_LINES = ['0.9', '0.10'] as const
export type WorkerBuildLine = (typeof WORKER_BUILD_LINES)[number]

export type WorkerBuildRelease = {
	readonly version: string
	readonly archive: string
	readonly sha256: string
}

const WORKER_BUILD_RELEASES: Record<WorkerBuildLine, WorkerBuildRelease> = {
	'0.9': {
		version: '0.9.0',
		archive:
			'https://static.crates.io/crates/worker-build/worker-build-0.9.0.crate',
		sha256: 'bdcd75703783317d833b09c6724d5e4f642ad23804d8d14e3ac362e990c7cab7',
	},
	'0.10': {
		version: '0.10.0',
		archive:
			'https://static.crates.io/crates/worker-build/worker-build-0.10.0.crate',
		sha256: 'a4b134a48e070cf95266943b6d9bf72ef966dbe4cfe123bcfd7646763bdaa207',
	},
}

const STABLE_SEMVER = /^(\d+\.\d+)\.\d+(?:\+.*)?$/

export type RustWorkerCrate = { readonly packageName: string }

function asRecord(candidate: unknown): Fields | undefined {
	if (
		typeof candidate !== 'object' ||
		candidate === null ||
		Array.isArray(candidate)
	) {
		return undefined
	}
	return { ...candidate }
}

function hasCdylib(lib: Fields): boolean {
	const types = lib['crate-type'] ?? lib['crate_type']
	return Array.isArray(types) && types.some(entry => entry === 'cdylib')
}

function tableDependsOnWorker(dependencies: Fields | undefined): boolean {
	if (!dependencies) return false
	return Object.entries(dependencies).some(([key, dependency]) => {
		const details = asRecord(dependency)
		return (
			details?.workspace === true ||
			(details?.package ?? key) === 'worker'
		)
	})
}

function dependsOnWorker(fields: Fields): boolean {
	if (tableDependsOnWorker(asRecord(fields.dependencies))) return true
	const targets = asRecord(fields.target)
	if (!targets) return false
	return Object.values(targets).some(target =>
		tableDependsOnWorker(asRecord(asRecord(target)?.dependencies)),
	)
}

// A cdylib can declare worker directly or inherit it under a workspace alias that Cargo resolves.
export function decodeRustWorkerCrate(
	parsed: unknown,
): RustWorkerCrate | undefined {
	const fields = asRecord(parsed)
	const pkg = asRecord(fields?.package)
	const lib = asRecord(fields?.lib)
	const packageName =
		typeof pkg?.name === 'string' && pkg.name !== '' ? pkg.name : undefined
	if (
		!fields ||
		!packageName ||
		!lib ||
		!hasCdylib(lib) ||
		!dependsOnWorker(fields)
	) {
		return undefined
	}
	return { packageName }
}

function pinnedWorkerDependency(
	packages: readonly Fields[],
	crateName: string,
	strings: (fields: Fields, key: string) => readonly string[],
): string | undefined {
	const cratePackage =
		packages.find(pkg => pkg.name === crateName && !('source' in pkg)) ??
		packages.find(pkg => pkg.name === crateName)
	if (!cratePackage) return undefined
	for (const dependency of strings(cratePackage, 'dependencies')) {
		const [name, version] = dependency.split(' ')
		if (name === 'worker' && version && !version.startsWith('(')) {
			return version
		}
	}
	return undefined
}

// Mirrors worker-build's Cargo.lock lookup: a version pinned in the crate's dependencies
// wins when multiple worker versions are locked; otherwise the single locked worker wins.
export function workerVersionFromLock(
	parsed: unknown,
	crateName: string,
	file: string,
): string {
	const refuse = (message: string): Error => refusal(file, message)
	const decode = decoder(refuse, 'a table')
	const packages = decode.records(
		decode.record(parsed, 'the lockfile'),
		'package',
	)
	const pinned = pinnedWorkerDependency(packages, crateName, decode.strings)
	if (pinned) return pinned
	const workers = packages.filter(pkg => pkg.name === 'worker')
	if (!workers.length) {
		throw refuse(
			'Cargo.lock does not lock the worker crate. Run cargo update and commit Cargo.lock',
		)
	}
	const versions = [
		...new Set(workers.map(pkg => decode.string(pkg, 'version'))),
	]
	const [version, ...others] = versions
	if (!version || others.length) {
		throw refuse(
			`Cargo.lock locks multiple worker versions (${versions.join(', ')}) and ${crateName} does not pin one`,
		)
	}
	return version
}

function isWorkerBuildLine(line: string): line is WorkerBuildLine {
	return WORKER_BUILD_LINES.some(supported => supported === line)
}

export function workerBuildReleaseFor(
	workerVersion: string,
	file: string,
): WorkerBuildRelease {
	const line = STABLE_SEMVER.exec(workerVersion)?.[1]
	if (!line) {
		throw refusal(
			file,
			`worker version ${workerVersion} is not a stable semver release`,
		)
	}
	if (!isWorkerBuildLine(line)) {
		throw refusal(
			file,
			`worker ${workerVersion} has no pinned worker-build release (supported worker lines: ${WORKER_BUILD_LINES.join(', ')})`,
		)
	}
	return WORKER_BUILD_RELEASES[line]
}

export function validateCargoLockCommand(): Command {
	return {
		program: 'cargo',
		args: ['metadata', '--format-version', '1', '--locked'],
	}
}

export function addWasmTargetCommand(): Command {
	return { program: 'rustup', args: ['target', 'add', WASM_TARGET] }
}

export function unpackWorkerBuildCommand(
	archive: string,
	directory: string,
): Command {
	return {
		program: 'tar',
		args: [
			'--extract',
			'--gzip',
			'--strip-components=1',
			'--file',
			archive,
			'--directory',
			directory,
		],
	}
}

export function installWorkerBuildCommand(
	sourceDirectory: string,
	installRoot: string,
): Command {
	return {
		program: 'cargo',
		args: [
			'install',
			'--path',
			sourceDirectory,
			'--locked',
			'--root',
			installRoot,
		],
	}
}

export function runWorkerBuildCommand(program: string): Command {
	return { program, args: ['--release', '--', '--locked'] }
}
