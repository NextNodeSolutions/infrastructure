import { BEND_VERSIONS } from './bend-cli.ts'
import { decoder } from './decode.ts'
import { EXECUTORS } from './executor.ts'
import { CARGO_CHECKS, repoPaths, safeRepoPath } from './repo-checks.ts'

import type { BuildPlan, CheckEntry } from './plan.ts'

const CHECK_KINDS = [
	'script',
	'audit',
	'cargo',
	'bend',
	'python-unittest',
	'shellcheck',
] as const

const REPO_BUILD_KINDS = ['cargo'] as const

export function decodeCheckEntry(parsed: unknown, source: string): CheckEntry {
	const invalid = (message: string): Error =>
		new Error(`${source}: ${message}`)
	const decode = decoder(invalid)
	const fields = decode.record(parsed, source)
	const kind = decode.oneOf(fields, 'kind', CHECK_KINDS)
	const name = decode.string(fields, 'name')
	const path = (key: string): string =>
		safeRepoPath(decode.string(fields, key), key, invalid)
	switch (kind) {
		case 'audit':
			return { kind, name }
		case 'script':
			return {
				kind,
				name,
				package: decode.string(fields, 'package'),
				script: decode.string(fields, 'script'),
				executor: decode.oneOf(fields, 'executor', EXECUTORS),
			}
		case 'cargo':
			return {
				kind,
				name,
				check: decode.oneOf(fields, 'check', CARGO_CHECKS),
			}
		case 'bend':
			return {
				kind,
				name,
				version: decode.oneOf(fields, 'version', BEND_VERSIONS),
				script: path('script'),
			}
		case 'python-unittest':
			return { kind, name, directory: path('directory') }
		case 'shellcheck':
			return {
				kind,
				name,
				files: repoPaths(
					decode.strings(fields, 'files'),
					'files',
					invalid,
				),
			}
		default:
			throw invalid('unsupported check kind')
	}
}

export function decodeBuildPlan(parsed: unknown, source: string): BuildPlan {
	const decode = decoder(message => new Error(`${source}: ${message}`))
	const fields = decode.record(parsed, source)
	if ('kind' in fields) {
		const kind = decode.oneOf(fields, 'kind', REPO_BUILD_KINDS)
		decode.onlyKeys(fields, ['kind'], source)
		return { kind }
	}
	if (!('packages' in fields)) {
		throw new Error(`${source}: packages must be a list of names`)
	}
	return {
		executor: decode.oneOf(fields, 'executor', EXECUTORS),
		packages: decode.strings(fields, 'packages'),
	}
}
