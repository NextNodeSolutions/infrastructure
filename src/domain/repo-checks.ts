import { BEND_VERSIONS } from './bend-cli.ts'
import { decoder } from './decode.ts'
import { refusal } from './refusal.ts'

import type { BendVersion } from './bend-cli.ts'
import type { Decoder, Fields, Invalid } from './decode.ts'

export const REPO_CHECKS_FILE = 'nextnode-checks.json'
export const CARGO_MANIFEST_FILE = 'Cargo.toml'
export const CARGO_LOCK_FILE = 'Cargo.lock'

export const CARGO_CHECKS = ['fmt', 'clippy', 'test'] as const
export type CargoCheckName = (typeof CARGO_CHECKS)[number]

export const BEND_LABEL = 'Proofs'
export const SHELLCHECK_LABEL = 'Shell lint'

export const CARGO_CHECK_LABELS: Record<CargoCheckName, string> = {
	fmt: 'Format',
	clippy: 'Clippy',
	test: 'Rust tests',
}

const UNSUPPORTED_PATH_CHARACTER = /[^a-zA-Z0-9_./-]/

export type CargoConfig = {
	readonly checks: readonly CargoCheckName[]
	readonly build: boolean
}

export type BendConfig = {
	readonly version: BendVersion
	readonly script: string
}

export type PythonConfig = {
	readonly unittest: readonly string[]
}

export type ShellcheckConfig = {
	readonly files: readonly string[]
}

export type RepoChecksConfig = {
	readonly cargo: CargoConfig | undefined
	readonly bend: BendConfig | undefined
	readonly python: PythonConfig | undefined
	readonly shellcheck: ShellcheckConfig | undefined
}

// A repo-relative POSIX path that cannot climb out of the checkout, inject a CLI option
// starting with "-", or carry line breaks and control characters.
export function safeRepoPath(
	path: string,
	key: string,
	invalid: Invalid,
): string {
	const invalidShape =
		path === '' ||
		UNSUPPORTED_PATH_CHARACTER.test(path) ||
		path.startsWith('/') ||
		path.startsWith('-') ||
		path
			.split('/')
			.some(
				segment =>
					segment === '' || segment === '.' || segment === '..',
			)
	if (invalidShape) {
		throw invalid(
			`${key} must be a repository-relative path using letters, digits, underscores, dots, hyphens, and slashes`,
		)
	}
	return path
}

function uniqueValues<Value extends string>(
	values: readonly Value[],
	label: string,
	invalid: Invalid,
): readonly Value[] {
	const seen = new Set<Value>()
	for (const entry of values) {
		if (seen.has(entry)) {
			throw invalid(`${label} lists ${entry} more than once`)
		}
		seen.add(entry)
	}
	return values
}

export function repoPaths(
	entries: readonly string[],
	label: string,
	invalid: Invalid,
): readonly string[] {
	if (!entries.length) {
		throw invalid(`${label} must list at least one path`)
	}
	return uniqueValues(
		entries.map(entry => safeRepoPath(entry, label, invalid)),
		label,
		invalid,
	)
}

function isCargoCheckName(candidate: string): candidate is CargoCheckName {
	return CARGO_CHECKS.some(known => known === candidate)
}

function decodeCargo(
	fields: Fields,
	decode: Decoder,
	invalid: Invalid,
): CargoConfig | undefined {
	const cargo = decode.optionalRecord(fields, 'cargo')
	if (!cargo) return undefined
	decode.onlyKeys(cargo, ['checks', 'build'], 'cargo')
	const rawChecks = decode.strings(cargo, 'checks', 'cargo.checks')
	const checks = rawChecks.map(candidate => {
		if (!isCargoCheckName(candidate)) {
			throw invalid(
				`cargo.checks entries must be one of ${CARGO_CHECKS.join(', ')}`,
			)
		}
		return candidate
	})
	uniqueValues(checks, 'cargo.checks', invalid)
	const build = 'build' in cargo ? decode.boolean(cargo, 'build') : false
	if (!checks.length && !build) {
		throw invalid('cargo must enable at least one check or build')
	}
	return { checks, build }
}

function decodeBend(
	fields: Fields,
	decode: Decoder,
	invalid: Invalid,
): BendConfig | undefined {
	const bend = decode.optionalRecord(fields, 'bend')
	if (!bend) return undefined
	decode.onlyKeys(bend, ['version', 'script'], 'bend')
	return {
		version: decode.oneOf(bend, 'version', BEND_VERSIONS, 'bend.version'),
		script: safeRepoPath(
			decode.string(bend, 'script'),
			'bend.script',
			invalid,
		),
	}
}

function decodePython(
	fields: Fields,
	decode: Decoder,
	invalid: Invalid,
): PythonConfig | undefined {
	const python = decode.optionalRecord(fields, 'python')
	if (!python) return undefined
	decode.onlyKeys(python, ['unittest'], 'python')
	return {
		unittest: repoPaths(
			decode.strings(python, 'unittest', 'python.unittest'),
			'python.unittest',
			invalid,
		),
	}
}

function decodeShellcheck(
	fields: Fields,
	decode: Decoder,
	invalid: Invalid,
): ShellcheckConfig | undefined {
	const shellcheck = decode.optionalRecord(fields, 'shellcheck')
	if (!shellcheck) return undefined
	decode.onlyKeys(shellcheck, ['files'], 'shellcheck')
	return {
		files: repoPaths(
			decode.strings(shellcheck, 'files', 'shellcheck.files'),
			'shellcheck.files',
			invalid,
		),
	}
}

export function decodeRepoChecks(
	parsed: unknown,
	file: string = REPO_CHECKS_FILE,
): RepoChecksConfig {
	const invalid: Invalid = message => refusal(file, message)
	const decode = decoder(invalid)
	const fields = decode.record(parsed, file)
	decode.onlyKeys(fields, ['cargo', 'bend', 'python', 'shellcheck'], file)
	const config: RepoChecksConfig = {
		cargo: decodeCargo(fields, decode, invalid),
		bend: decodeBend(fields, decode, invalid),
		python: decodePython(fields, decode, invalid),
		shellcheck: decodeShellcheck(fields, decode, invalid),
	}
	if (!config.cargo && !config.bend && !config.python && !config.shellcheck) {
		throw invalid(
			'the file declares nothing to check: configure cargo, bend, python, or shellcheck',
		)
	}
	return config
}
