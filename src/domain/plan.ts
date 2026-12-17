import {
	AUDIT_LABEL,
	declaredChecks,
	hasBuildScript,
	repositoryChecks,
} from './checks.ts'
import {
	BEND_LABEL,
	CARGO_CHECK_LABELS,
	SHELLCHECK_LABEL,
} from './repo-checks.ts'

import type { BendVersion } from './bend-cli.ts'
import type { Stage } from './checks.ts'
import type { Executor } from './executor.ts'
import type { CargoCheckName, RepoChecksConfig } from './repo-checks.ts'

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

export type CargoCheck = {
	readonly kind: 'cargo'
	readonly name: string
	readonly check: CargoCheckName
}

export type BendCheck = {
	readonly kind: 'bend'
	readonly name: string
	readonly version: BendVersion
	readonly script: string
}

export type PythonUnittestCheck = {
	readonly kind: 'python-unittest'
	readonly name: string
	readonly directory: string
}

export type ShellcheckCheck = {
	readonly kind: 'shellcheck'
	readonly name: string
	readonly files: readonly string[]
}

export type CheckEntry =
	| ScriptCheck
	| AuditCheck
	| CargoCheck
	| BendCheck
	| PythonUnittestCheck
	| ShellcheckCheck

export type PnpmBuildPlan = {
	readonly executor: Executor
	readonly packages: readonly string[]
}

export type CargoBuildPlan = {
	readonly kind: 'cargo'
}

export type BuildPlan = PnpmBuildPlan | CargoBuildPlan

// Security and code quality run on every push. The merge checks run once the pull
// request is ready for review, and Build once security and code quality passed.
export type Plan = {
	readonly security: readonly AuditCheck[]
	readonly quality: readonly CheckEntry[]
	readonly merge: readonly CheckEntry[]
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

export function repoChecksPlanFor(config: RepoChecksConfig): Plan {
	const cargoEntries: readonly CargoCheck[] = (
		config.cargo?.checks ?? []
	).map(check => ({
		kind: 'cargo',
		name: CARGO_CHECK_LABELS[check],
		check,
	}))
	const pythonEntries: readonly PythonUnittestCheck[] = (
		config.python?.unittest ?? []
	).map(directory => ({
		kind: 'python-unittest',
		name: `Python tests (${directory})`,
		directory,
	}))
	const shellcheckEntries: readonly ShellcheckCheck[] = config.shellcheck
		? [
				{
					kind: 'shellcheck',
					name: SHELLCHECK_LABEL,
					files: config.shellcheck.files,
				},
			]
		: []
	const mergeEntries: readonly BendCheck[] = config.bend
		? [
				{
					kind: 'bend',
					name: BEND_LABEL,
					version: config.bend.version,
					script: config.bend.script,
				},
			]
		: []
	return {
		security: [],
		quality: [...cargoEntries, ...pythonEntries, ...shellcheckEntries],
		merge: mergeEntries,
		build: config.cargo?.build ? { kind: 'cargo' } : undefined,
	}
}
