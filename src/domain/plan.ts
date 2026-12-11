import {
	AUDIT_LABEL,
	declaredChecks,
	hasBuildScript,
	repositoryChecks,
} from './checks.ts'
import { decoder } from './decode.ts'
import { EXECUTORS } from './executor.ts'

import type { Stage } from './checks.ts'
import type { Executor } from './executor.ts'

export type Package = {
	readonly name: string
	readonly directory: string
	readonly scripts: readonly string[]
}

export type ScriptCheck = {
	readonly kind: 'script'
	readonly name: string
	readonly package: string
	readonly script: string
	readonly executor: Executor
}

export type AuditCheck = {
	readonly kind: 'audit'
	readonly name: string
}

export type CheckEntry = ScriptCheck | AuditCheck

const CHECK_KINDS = ['script', 'audit'] as const

export type BuildPlan = {
	readonly executor: Executor
	readonly packages: readonly string[]
}

// Security and code quality run on every push. The merge checks run once the pull
// request is ready for review, and Build once security and code quality passed.
export type Plan = {
	readonly security: readonly AuditCheck[]
	readonly quality: readonly ScriptCheck[]
	readonly merge: readonly ScriptCheck[]
	readonly build: BuildPlan | undefined
}

function packageChecks(
	packages: readonly Package[],
	executor: Executor,
	stage: Stage,
): readonly ScriptCheck[] {
	return packages.flatMap(member =>
		declaredChecks(member.scripts)
			.filter(check => check.stage === stage)
			.map(check => ({
				kind: 'script' as const,
				name:
					executor === 'single'
						? check.label
						: `${check.label} (${member.name})`,
				package: member.name,
				script: check.script,
				executor,
			})),
	)
}

// A single package is its own root, so its scripts are already its checks. A workspace
// root runs its script from the root itself, with no package of the graph built first.
function rootChecks(
	root: Package,
	executor: Executor,
	stage: Stage,
): readonly ScriptCheck[] {
	if (executor === 'single') return []
	return repositoryChecks(root.scripts)
		.filter(check => check.stage === stage)
		.map(check => ({
			kind: 'script' as const,
			name: check.label,
			package: root.name,
			script: check.script,
			executor: 'single' as const,
		}))
}

export function planFor(
	root: Package,
	packages: readonly Package[],
	executor: Executor,
): Plan {
	const building = packages
		.filter(member => hasBuildScript(member.scripts))
		.map(member => member.name)
	const staged = (stage: Stage): readonly ScriptCheck[] => [
		...packageChecks(packages, executor, stage),
		...rootChecks(root, executor, stage),
	]
	return {
		security: [{ kind: 'audit', name: AUDIT_LABEL }],
		quality: staged('quality'),
		merge: staged('merge'),
		build: building.length ? { executor, packages: building } : undefined,
	}
}

export function decodeCheckEntry(parsed: unknown, source: string): CheckEntry {
	const decode = decoder(message => new Error(`${source}: ${message}`))
	const fields = decode.record(parsed, source)
	const kind = decode.oneOf(fields, 'kind', CHECK_KINDS)
	const name = decode.string(fields, 'name')
	if (kind === 'audit') return { kind, name }
	return {
		kind,
		name,
		package: decode.string(fields, 'package'),
		script: decode.string(fields, 'script'),
		executor: decode.oneOf(fields, 'executor', EXECUTORS),
	}
}

export function decodeBuildPlan(parsed: unknown, source: string): BuildPlan {
	const decode = decoder(message => new Error(`${source}: ${message}`))
	const fields = decode.record(parsed, source)
	if (!('packages' in fields)) {
		throw new Error(`${source}: packages must be a list of names`)
	}
	return {
		executor: decode.oneOf(fields, 'executor', EXECUTORS),
		packages: decode.strings(fields, 'packages'),
	}
}
