import {
	AUDIT_LABEL,
	BUILD_SCRIPT,
	declaredChecks,
	hasBuildScript,
	repositoryChecks,
} from './checks.ts'
import { markdownTable } from './markdown-table.ts'
import { REPO_CHECKS_FILE } from './repo-checks.ts'

import type { Executor } from './executor.ts'
import type { Row } from './markdown-table.ts'
import type { CheckEntry, Package, Plan } from './plan.ts'
import type { Selection } from './selection.ts'

export type Discovery = {
	readonly selection: Selection
	readonly executor: Executor
	readonly root: Package
	readonly packages: readonly Package[]
	// The names of the merge-stage checks selected for this run.
	readonly merge: readonly string[]
	readonly isPullRequest: boolean
	readonly programRevision: string
}

export type RepoChecksDiscovery = {
	readonly plan: Plan
	readonly isPullRequest: boolean
	readonly programRevision: string
}

export const NO_MANIFEST_SUMMARY = `Nothing to check: the repository root holds neither package.json nor ${REPO_CHECKS_FILE}.\n`

export function renderSummary(discovery: Discovery): string {
	const rows = discovery.packages.map(member => [
		`\`${member.name}\``,
		`\`${member.directory}\``,
		checkNames(member.scripts),
	])
	return [
		`Selected ${discovery.selection.reason}. Executor: ${discovery.executor}.`,
		'',
		...markdownTable(['Package', 'Directory', 'Checks'], rows),
		'',
		`Once for the whole repository: ${repositoryWide(discovery).join(', ')}.`,
		'',
		mergeGate(discovery.merge, discovery.isPullRequest),
		'',
		`Checks program at \`${discovery.programRevision}\`.`,
		'',
	].join('\n')
}

function checkTarget(entry: CheckEntry): string {
	switch (entry.kind) {
		case 'cargo':
			return `cargo ${entry.check}`
		case 'bend':
			return `\`${entry.script}\` (Bend ${entry.version})`
		case 'python-unittest':
			return `\`${entry.directory}\``
		case 'shellcheck':
			return entry.files.map(file => `\`${file}\``).join(', ')
		case 'audit':
			return 'pnpm-lock.yaml'
		case 'script':
			return `\`${entry.script}\``
		default:
			throw new Error('Unsupported check entry')
	}
}

export function renderRepoChecksSummary(
	discovery: RepoChecksDiscovery,
): string {
	const rows: Row[] = [
		...discovery.plan.quality.map(entry => [
			entry.name,
			'quality',
			checkTarget(entry),
		]),
		...discovery.plan.merge.map(entry => [
			entry.name,
			'merge',
			checkTarget(entry),
		]),
	]
	if (discovery.plan.build && 'kind' in discovery.plan.build) {
		rows.push(['Build', 'build', 'cargo build --release'])
	}
	const mergeNames = discovery.plan.merge.map(entry => entry.name)
	return [
		`Selected opt-in repository checks from \`${REPO_CHECKS_FILE}\`.`,
		'',
		...markdownTable(['Check', 'Stage', 'Target'], rows),
		'',
		mergeGate(mergeNames, discovery.isPullRequest),
		'',
		`Checks program at \`${discovery.programRevision}\`.`,
		'',
	].join('\n')
}

function repositoryWide(discovery: Discovery): readonly string[] {
	const declared =
		discovery.executor === 'single'
			? []
			: repositoryChecks(discovery.root.scripts)
	return [...declared.map(check => check.label), AUDIT_LABEL]
}

function mergeGate(names: readonly string[], isPullRequest: boolean): string {
	if (!names.length) return 'No merge-stage checks.'
	const prefix = isPullRequest
		? 'Gated on Ready for review (deferred while draft)'
		: 'Merge-stage checks (run immediately outside pull requests)'
	return `${prefix}: ${names.join(', ')}.`
}

function checkNames(scripts: readonly string[]): string {
	const names = declaredChecks(scripts).map(check => check.script)
	if (hasBuildScript(scripts)) names.push(BUILD_SCRIPT)
	return names.join(', ')
}
