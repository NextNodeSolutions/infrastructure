import { describe, expect, it } from 'vitest'

import {
	AUDIT_LABEL,
	BUILD_SCRIPT,
	declaredChecks,
	hasBuildScript,
	repositoryChecks,
} from '../../src/domain/checks.ts'
import {
	AUDIT,
	buildCommands,
	checkCommands,
	INSTALL,
	listPackages,
} from '../../src/domain/commands.ts'
import { executorFor } from '../../src/domain/executor.ts'
import { decodeManifest } from '../../src/domain/manifest.ts'
import { NOTHING_TO_CHECK, outputsFor } from '../../src/domain/outputs.ts'
import {
	decodeBuildPlan,
	decodeCheckEntry,
	planFor,
} from '../../src/domain/plan.ts'
import { Refusal } from '../../src/domain/refusal.ts'
import {
	filterArguments,
	selectAgainstBase,
	SINGLE_PACKAGE,
	WITHOUT_BASE,
} from '../../src/domain/selection.ts'
import { renderSummary } from '../../src/domain/summary.ts'
import { readToolchain } from '../../src/domain/toolchain.ts'

function captureRefusal(run: () => unknown): Refusal {
	try {
		run()
	} catch (thrown: unknown) {
		expect(thrown).toBeInstanceOf(Refusal)
		if (thrown instanceof Refusal) return thrown
	}
	throw new Error('expected Refusal to be thrown')
}

describe('executorFor', () => {
	it('returns single when there is no pnpm-workspace.yaml even if turbo.json exists', () => {
		expect(
			executorFor({ hasWorkspaceFile: false, hasTurboFile: false }),
		).toBe('single')
		expect(
			executorFor({ hasWorkspaceFile: false, hasTurboFile: true }),
		).toBe('single')
	})

	it('distinguishes pnpm and turbo workspaces', () => {
		expect(
			executorFor({ hasWorkspaceFile: true, hasTurboFile: false }),
		).toBe('pnpm')
		expect(
			executorFor({ hasWorkspaceFile: true, hasTurboFile: true }),
		).toBe('turbo')
	})
})

describe('decodeManifest and readToolchain', () => {
	it('decodes manifest fields and pins pnpm and Node major', () => {
		const manifest = decodeManifest(
			{
				name: '@nextnode-solutions/demo',
				version: '1.2.3',
				packageManager: 'pnpm@10.11.0+sha512.abcdef0123456789',
				engines: { node: '>=24.0.0' },
				scripts: { lint: 'oxlint --type-aware', build: 'tsdown' },
			},
			'package.json',
		)
		expect(manifest.scripts).toEqual(['lint', 'build'])
		expect(readToolchain(manifest)).toEqual({
			pnpmVersion: '10.11.0',
			nodeMajor: 24,
		})
	})

	it('refuses missing or non-pnpm packageManager with an annotation on package.json', () => {
		const missing = decodeManifest(
			{ engines: { node: '>=24' } },
			'package.json',
		)
		const wrongManager = decodeManifest(
			{ packageManager: 'npm@10.0.0', engines: { node: '>=24' } },
			'package.json',
		)
		const unpinned = decodeManifest(
			{ packageManager: 'pnpm@^10.0.0', engines: { node: '>=24' } },
			'package.json',
		)

		for (const candidate of [missing, wrongManager, unpinned]) {
			const thrown = captureRefusal(() => readToolchain(candidate))
			expect(thrown.file).toBe('package.json')
			expect(thrown.message).toContain('packageManager')
		}
	})

	it('refuses missing, non-numeric, or unsupported (<22) engines.node', () => {
		const missing = decodeManifest(
			{ packageManager: 'pnpm@10.11.0' },
			'package.json',
		)
		const nonNumeric = decodeManifest(
			{ packageManager: 'pnpm@10.11.0', engines: { node: 'lts/*' } },
			'package.json',
		)
		const tooOld = decodeManifest(
			{ packageManager: 'pnpm@10.11.0', engines: { node: '>=20.11.0' } },
			'package.json',
		)

		expect(() => readToolchain(missing)).toThrow(/engines\.node/)
		expect(() => readToolchain(nonNumeric)).toThrow(/engines\.node/)
		expect(() => readToolchain(tooOld)).toThrow(/Node 22 or later/)
	})

	it('refuses non-object manifests and non-object engines', () => {
		expect(() => decodeManifest([], 'package.json')).toThrow(Refusal)
		expect(() => decodeManifest(null, 'package.json')).toThrow(Refusal)
		expect(() => decodeManifest({ engines: '24' }, 'package.json')).toThrow(
			Refusal,
		)
	})
})

describe('checks catalogue, planFor, and decoders', () => {
	it('filters only known checks and identifies repository-wide root checks', () => {
		const scripts = [
			'format',
			'lint',
			'proof:check',
			'custom:script',
			BUILD_SCRIPT,
		]
		expect(declaredChecks(scripts).map(check => check.script)).toEqual([
			'lint',
			'proof:check',
		])
		expect(repositoryChecks(scripts).map(check => check.script)).toEqual([
			'proof:check',
		])
		expect(hasBuildScript(scripts)).toBe(true)
		expect(hasBuildScript(['lint'])).toBe(false)
	})

	it('plans single-package checks without duplicating root checks and always appends Security audit', () => {
		const root = {
			name: '@nextnode-solutions/app',
			directory: '.',
			scripts: ['lint', 'proof:check', 'build'],
		}
		const plan = planFor(root, [root], 'single')

		expect(plan.checks).toEqual([
			{
				kind: 'script',
				name: 'Lint',
				package: '@nextnode-solutions/app',
				script: 'lint',
				executor: 'single',
			},
			{
				kind: 'script',
				name: 'Proofs',
				package: '@nextnode-solutions/app',
				script: 'proof:check',
				executor: 'single',
			},
			{ kind: 'audit', name: AUDIT_LABEL },
		])
		expect(plan.build).toEqual({
			executor: 'single',
			packages: ['@nextnode-solutions/app'],
		})
	})

	it('plans workspace package checks, root repository-wide checks only, and Security audit even when no packages match', () => {
		const root = {
			name: '@nextnode-solutions/mono',
			directory: '.',
			scripts: ['lint', 'test:unit', 'proof:check'],
		}
		const pkg = {
			name: '@nextnode-solutions/web',
			directory: 'apps/web',
			scripts: ['type-check', 'proof:check', 'build'],
		}

		const fullPlan = planFor(root, [pkg], 'pnpm')
		expect(fullPlan.checks).toEqual([
			{
				kind: 'script',
				name: 'TypeScript (@nextnode-solutions/web)',
				package: '@nextnode-solutions/web',
				script: 'type-check',
				executor: 'pnpm',
			},
			{
				kind: 'script',
				name: 'Proofs (@nextnode-solutions/web)',
				package: '@nextnode-solutions/web',
				script: 'proof:check',
				executor: 'pnpm',
			},
			{
				kind: 'script',
				name: 'Proofs',
				package: '@nextnode-solutions/mono',
				script: 'proof:check',
				executor: 'single',
			},
			{ kind: 'audit', name: AUDIT_LABEL },
		])
		expect(fullPlan.build).toEqual({
			executor: 'pnpm',
			packages: ['@nextnode-solutions/web'],
		})

		const markdownOnlyPlan = planFor(root, [], 'pnpm')
		expect(markdownOnlyPlan.checks).toEqual([
			{
				kind: 'script',
				name: 'Proofs',
				package: '@nextnode-solutions/mono',
				script: 'proof:check',
				executor: 'single',
			},
			{ kind: 'audit', name: AUDIT_LABEL },
		])
		expect(markdownOnlyPlan.build).toBeUndefined()
	})

	it('round-trips valid check entries and build plans and rejects malformed payloads', () => {
		const scriptEntry = decodeCheckEntry(
			{
				kind: 'script',
				name: 'Lint',
				package: 'app',
				script: 'lint',
				executor: 'single',
			},
			'CHECK',
		)
		expect(scriptEntry).toEqual({
			kind: 'script',
			name: 'Lint',
			package: 'app',
			script: 'lint',
			executor: 'single',
		})

		const auditEntry = decodeCheckEntry(
			{ kind: 'audit', name: AUDIT_LABEL },
			'CHECK',
		)
		expect(auditEntry).toEqual({ kind: 'audit', name: AUDIT_LABEL })

		expect(() => decodeCheckEntry({ name: 'Lint' }, 'CHECK')).toThrow(
			/kind is missing/,
		)
		expect(() =>
			decodeCheckEntry({ kind: 'shell', name: 'x' }, 'CHECK'),
		).toThrow(/kind must be one of/)
		expect(() =>
			decodeCheckEntry(
				{
					kind: 'script',
					name: 'Lint',
					package: 'app',
					executor: 'single',
				},
				'CHECK',
			),
		).toThrow(/script is missing/)

		expect(
			decodeBuildPlan(
				{ executor: 'turbo', packages: ['@a/one', '@a/two'] },
				'BUILD',
			),
		).toEqual({ executor: 'turbo', packages: ['@a/one', '@a/two'] })

		expect(() => decodeBuildPlan({ executor: 'pnpm' }, 'BUILD')).toThrow(
			/packages must be a list of names/,
		)
		expect(() =>
			decodeBuildPlan({ executor: 'pnpm', packages: [42] }, 'BUILD'),
		).toThrow(/packages must list strings/)
	})
})

describe('commands, selection, outputs, and summary', () => {
	it('builds argument arrays for every executor without shell interpolation', () => {
		expect(INSTALL).toEqual({
			program: 'pnpm',
			args: ['install', '--frozen-lockfile'],
		})
		expect(AUDIT).toEqual({
			program: 'pnpm',
			args: ['audit', '--audit-level', 'high'],
		})

		expect(
			checkCommands({
				kind: 'script',
				name: 'Lint',
				package: 'app',
				script: 'lint',
				executor: 'single',
			}),
		).toEqual([{ program: 'pnpm', args: ['run', 'lint'] }])

		expect(
			checkCommands({
				kind: 'script',
				name: 'Lint (@nn/lib)',
				package: '@nn/lib',
				script: 'lint',
				executor: 'pnpm',
			}),
		).toEqual([
			{
				program: 'pnpm',
				args: [
					'-r',
					'--if-present',
					'--filter',
					'@nn/lib^...',
					'run',
					'build',
				],
			},
			{
				program: 'pnpm',
				args: ['-r', '--filter', '@nn/lib', 'run', 'lint'],
			},
		])

		expect(
			checkCommands({
				kind: 'script',
				name: 'Lint (@nn/lib)',
				package: '@nn/lib',
				script: 'lint',
				executor: 'turbo',
			}),
		).toEqual([
			{
				program: 'pnpm',
				args: ['exec', 'turbo', 'run', 'lint', '--filter=@nn/lib'],
			},
		])

		expect(
			buildCommands({ executor: 'pnpm', packages: ['@nn/a', '@nn/b'] }),
		).toEqual([
			{
				program: 'pnpm',
				args: [
					'-r',
					'--if-present',
					'--filter=@nn/a...',
					'--filter=@nn/b...',
					'run',
					'build',
				],
			},
		])

		expect(
			buildCommands({ executor: 'turbo', packages: ['@nn/a'] }),
		).toEqual([
			{
				program: 'pnpm',
				args: ['exec', 'turbo', 'run', 'build', '--filter=@nn/a'],
			},
		])

		expect(listPackages(['--filter', '...[main]'])).toEqual({
			program: 'pnpm',
			args: [
				'-r',
				'--filter',
				'...[main]',
				'ls',
				'--depth',
				'-1',
				'--json',
			],
		})
	})

	it('selects all packages when a root file changes and excludes Markdown and test-only dependents otherwise', () => {
		expect(selectAgainstBase('abc1234', true)).toEqual({
			scope: 'everything',
			reason: 'every package, because a root file changed',
		})
		const changed = selectAgainstBase('abc1234', false)
		expect(filterArguments(changed)).toEqual([
			'--filter',
			'...[abc1234]',
			'--changed-files-ignore-pattern',
			'**/*.md',
			'--test-pattern',
			'**/*.{test,spec}.*',
		])
		expect(filterArguments(SINGLE_PACKAGE)).toEqual([])
		expect(filterArguments(WITHOUT_BASE)).toEqual([])
	})

	it('encodes outputs and renders repository-wide checks in the summary', () => {
		expect(NOTHING_TO_CHECK).toEqual({ node: '', checks: '[]', build: '' })
		const root = {
			name: 'mono',
			directory: '.',
			scripts: ['proof:check'],
		}
		const pkg = {
			name: '@nn/web',
			directory: 'apps/web',
			scripts: ['lint'],
		}
		const plan = planFor(root, [pkg], 'pnpm')
		const outputs = outputsFor(
			{ pnpmVersion: '10.11.0', nodeMajor: 24 },
			plan,
		)
		expect(outputs.node).toBe('24')
		expect(outputs.build).toBe('')
		expect(JSON.parse(outputs.checks)).toHaveLength(3)

		const summary = renderSummary({
			selection: selectAgainstBase('origin/main', false),
			executor: 'pnpm',
			root,
			packages: [pkg],
			programRevision: 'deadbeef',
		})
		expect(summary).toContain(
			'Once for the whole repository: Proofs, Security audit.',
		)
		expect(summary).toContain('`deadbeef`')
	})
})
