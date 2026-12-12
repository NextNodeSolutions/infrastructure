import { describe, expect, it } from 'vitest'

import {
	applyMigrations,
	buildImage,
	bundle,
	deployableBuild,
	installProfileOf,
	pack,
	programInstall,
	publish,
	scopeRegistry,
	upload,
} from '../../src/domain/deploy-commands.ts'
import {
	deployOutputs,
	NOTHING_TO_DEPLOY,
	planOutputs,
	verifyOutputs,
} from '../../src/domain/deploy-outputs.ts'
import {
	NEVER_DEPLOYED,
	publicationVerdict,
	short,
	verdictFor,
} from '../../src/domain/deploy-selection.ts'
import {
	renderBuilt,
	renderJobFailure,
	renderProposal,
	renderRelease,
	renderReleased,
	renderStandingOutcome,
	stagedWorker,
} from '../../src/domain/deploy-summary.ts'
import { markdownTable } from '../../src/domain/markdown-table.ts'
import {
	DEPLOYMENTS_BRANCH,
	occasionOf,
	opensStanding,
	refuseUnlessStanding,
	standingPullRequest,
} from '../../src/domain/occasion.ts'
import {
	decodeVaultConfig,
	isTailnetPeer,
	refuseUntrustedTailnetHost,
	tailnetSuffix,
	VAULT_DEFAULTS,
} from '../../src/domain/platform.ts'
import { PULUMI_CLI, unpackPulumi } from '../../src/domain/pulumi-cli.ts'
import { releaseFailure } from '../../src/domain/release-failure.ts'
import {
	FIRST_ATTACHMENT_HEALTH_BUDGET_MS,
	formatDistributionPlain,
	formatRevision,
	formatRevisionPlain,
	HEALTH_BUDGET_MS,
	healthBudgetMs,
	rollbackMessage,
	sameDistribution,
	servesUploadedVersion,
} from '../../src/domain/release-policy.ts'
import { runIdIn, runUrl } from '../../src/domain/run.ts'

import type { PullRequestEvent } from '../../src/domain/occasion.ts'
import type {
	AttemptedRelease,
	HealthFailure,
	RollbackOutcome,
	ServingRevision,
} from '../../src/domain/release-policy.ts'

const BASE_EVENT: PullRequestEvent = {
	owner: 'NextNodeSolutions',
	repository: 'demo',
	repositoryId: '999',
	visibility: 'private',
	defaultBranch: 'main',
	number: 1,
	baseRef: 'main',
	headRef: 'feat/x',
	headSha: 'abcdef1234567890',
	origin: 'this repository',
	sender: 'walid-mos',
}

describe('occasion and standing pull request rules', () => {
	it('classifies proposals, standing releases, elsewhere branches, and refuses non-default PRs into deployments', () => {
		expect(occasionOf(BASE_EVENT)).toBe('proposal')
		expect(opensStanding(BASE_EVENT)).toBe(true)

		const standing: PullRequestEvent = {
			...BASE_EVENT,
			baseRef: DEPLOYMENTS_BRANCH,
			headRef: 'main',
		}
		expect(occasionOf(standing)).toBe('release')
		expect(() => refuseUnlessStanding(standing)).not.toThrow()
		expect(opensStanding(standing)).toBe(false)

		const elsewhere: PullRequestEvent = {
			...BASE_EVENT,
			baseRef: 'develop',
		}
		expect(occasionOf(elsewhere)).toBe('elsewhere')
		expect(() => refuseUnlessStanding(elsewhere)).toThrow(
			/Only the standing/,
		)
		expect(() => refuseUnlessStanding(BASE_EVENT)).toThrow(
			/Only the standing/,
		)

		// A fork or non-default branch targeting deployments must be rejected outright.
		expect(() =>
			occasionOf({
				...BASE_EVENT,
				baseRef: DEPLOYMENTS_BRANCH,
				headRef: 'feat/sneak',
			}),
		).toThrow(/Only main deploys/)
		expect(() =>
			occasionOf({
				...BASE_EVENT,
				baseRef: DEPLOYMENTS_BRANCH,
				headRef: 'main',
				origin: 'a fork',
			}),
		).toThrow(/Only main deploys/)

		// Forks and dependabot[bot] cannot open the standing PR.
		expect(opensStanding({ ...BASE_EVENT, origin: 'a fork' })).toBe(false)
		expect(
			opensStanding({ ...BASE_EVENT, sender: 'dependabot[bot]' }),
		).toBe(false)

		expect(standingPullRequest(BASE_EVENT)).toMatchObject({
			base: DEPLOYMENTS_BRANCH,
			head: 'main',
			title: 'Deployments of main',
		})
	})
})

describe('deploy selection, commands, outputs, and summaries', () => {
	const deployable = {
		name: 'demo-web',
		kind: 'worker' as const,
		directory: 'apps/web',
		package: '@nn/web',
	}

	it('decides deployment verdicts across git ancestry and npm publication states', () => {
		expect(short('1234567890abcdef')).toBe('1234567')
		expect(NEVER_DEPLOYED).toEqual({
			deploys: true,
			reason: 'never deployed',
		})
		expect(
			verdictFor(deployable, '1234567890', {
				relation: 'older',
				changed: 'everything',
			}),
		).toEqual({ deploys: true, reason: 'changed since 1234567' })
		expect(
			verdictFor(deployable, '1234567890', {
				relation: 'older',
				changed: ['@nn/web'],
			}),
		).toEqual({ deploys: true, reason: 'changed since 1234567' })
		expect(
			verdictFor(deployable, '1234567890', {
				relation: 'older',
				changed: ['@nn/api'],
			}),
		).toEqual({ deploys: false, reason: 'unchanged since 1234567' })
		expect(
			verdictFor(deployable, '1234567890', { relation: 'same' }).deploys,
		).toBe(false)
		expect(
			verdictFor(deployable, '1234567890', { relation: 'newer' }).deploys,
		).toBe(false)
		expect(
			verdictFor(deployable, '1234567890', { relation: 'unrelated' })
				.deploys,
		).toBe(true)

		expect(
			publicationVerdict({
				version: '1.2.0',
				registry: 'lacks this version',
			}).deploys,
		).toBe(true)
		expect(
			publicationVerdict({
				version: '1.2.0',
				registry: 'has this version',
			}).deploys,
		).toBe(false)
	})

	it('selects install profiles and builds publish/build/docker/wrangler commands safely', () => {
		expect(installProfileOf('worker', 'build')).toBe('deploying')
		expect(installProfileOf('worker', 'release')).toBe('deploying')
		expect(installProfileOf('package', 'build')).toBe('plain')
		expect(installProfileOf('package', 'release')).toBe('plain')
		expect(installProfileOf('hetzner', 'build')).toBe('plain')
		expect(installProfileOf('hetzner', 'release')).toBe('deploying')
		expect(programInstall('plain')).toEqual({
			program: 'pnpm',
			args: [
				'install',
				'--frozen-lockfile',
				'--prod',
				'--ignore-scripts',
				'--no-optional',
			],
		})
		expect(programInstall('deploying')).toEqual({
			program: 'pnpm',
			args: [
				'install',
				'--frozen-lockfile',
				'--prod',
				'--ignore-scripts',
			],
		})

		expect(
			deployableBuild(
				{ ...deployable, executor: 'single', siblings: [] },
				['lint'],
			),
		).toEqual([])
		expect(
			deployableBuild(
				{ ...deployable, executor: 'single', siblings: [] },
				['build'],
			),
		).toEqual([{ program: 'pnpm', args: ['run', 'build'] }])
		// Workspace packages without their own build script still invoke workspace build so
		// upstream workspace dependencies are built before bundling or packing.
		expect(
			deployableBuild({ ...deployable, executor: 'pnpm', siblings: [] }, [
				'lint',
			]),
		).toEqual([
			{
				program: 'pnpm',
				args: [
					'-r',
					'--if-present',
					'--filter=@nn/web...',
					'run',
					'build',
				],
			},
		])
		expect(
			deployableBuild(
				{ ...deployable, executor: 'turbo', siblings: [] },
				['lint'],
			),
		).toEqual([
			{
				program: 'pnpm',
				args: ['exec', 'turbo', 'run', 'build', '--filter=@nn/web'],
			},
		])

		expect(
			buildImage('apps/api', 'apps/api/Dockerfile', '/tmp/api.tar'),
		).toEqual({
			program: 'docker',
			args: [
				'buildx',
				'build',
				'--platform=linux/amd64',
				'--output',
				'type=docker,dest=/tmp/api.tar',
				'--file',
				'apps/api/Dockerfile',
				'--',
				'apps/api',
			],
		})
		expect(pack('/tmp/pkg')).toEqual({
			program: 'pnpm',
			args: ['pack', '--pack-destination', '/tmp/pkg'],
		})
		expect(bundle('/bin/wrangler', '/tmp/w.json', '/tmp/out')).toEqual({
			program: '/bin/wrangler',
			args: [
				'deploy',
				'--dry-run',
				'--config',
				'/tmp/w.json',
				'--outdir',
				'/tmp/out',
			],
		})
		expect(
			applyMigrations('/bin/wrangler', '/tmp/w.json', 'demo-db'),
		).toEqual({
			program: '/bin/wrangler',
			args: [
				'd1',
				'migrations',
				'apply',
				'demo-db',
				'--remote',
				'--config',
				'/tmp/w.json',
			],
		})
		expect(upload('/bin/wrangler', '/tmp/w.json', 'release abc')).toEqual({
			program: '/bin/wrangler',
			args: [
				'deploy',
				'--config',
				'/tmp/w.json',
				'--message',
				'release abc',
			],
		})

		expect(scopeRegistry('unscoped', 'https://registry.npmjs.org')).toEqual(
			[],
		)
		expect(
			scopeRegistry('@nextnode/logger', 'https://registry.npmjs.org'),
		).toEqual(['--@nextnode:registry=https://registry.npmjs.org'])

		const withProvenance = publish('/tmp/pkg.tgz', {
			name: '@nextnode/logger',
			access: 'public',
			tag: 'latest',
			registry: 'https://registry.npmjs.org',
			configuration: '/tmp/.npmrc',
			provenance: '/tmp/provenance.json',
		})
		expect(withProvenance).toEqual({
			program: 'npm',
			args: [
				'publish',
				'/tmp/pkg.tgz',
				'--access',
				'public',
				'--tag',
				'latest',
				'--ignore-scripts',
				'--userconfig',
				'/tmp/.npmrc',
				'--registry=https://registry.npmjs.org',
				'--@nextnode:registry=https://registry.npmjs.org',
				'--provenance-file',
				'/tmp/provenance.json',
			],
		})

		const withoutProvenance = publish('/tmp/pkg.tgz', {
			name: 'unscoped',
			access: 'public',
			tag: 'latest',
			registry: 'https://registry.npmjs.org',
			configuration: '/tmp/.npmrc',
			provenance: undefined,
		})
		expect(withoutProvenance).toEqual({
			program: 'npm',
			args: [
				'publish',
				'/tmp/pkg.tgz',
				'--access',
				'public',
				'--tag',
				'latest',
				'--ignore-scripts',
				'--userconfig',
				'/tmp/.npmrc',
				'--registry=https://registry.npmjs.org',
			],
		})
	})

	it('formats outputs, tables, standing outcomes, and job summaries', () => {
		expect(NOTHING_TO_DEPLOY).toEqual({ node: '', builds: '[]' })
		expect(planOutputs('missing')).toEqual({ anchor: 'true' })
		expect(planOutputs('open')).toEqual({ anchor: '' })
		expect(planOutputs('not looked for')).toEqual({ anchor: '' })
		expect(verifyOutputs('/tmp/prog', 'worker')).toEqual({
			program: '/tmp/prog',
			vault: 'true',
		})
		expect(verifyOutputs('/tmp/prog', 'hetzner')).toEqual({
			program: '/tmp/prog',
			vault: 'true',
		})
		expect(verifyOutputs('/tmp/prog', 'package')).toEqual({
			program: '/tmp/prog',
			vault: '',
		})

		const out = deployOutputs({
			toolchain: { pnpmVersion: '10.11.0', nodeMajor: 24 },
			executor: 'pnpm',
			deployables: [deployable],
			declared: [deployable.directory],
		})
		expect(out.node).toBe('24')
		expect(JSON.parse(out.builds)).toEqual([
			{ ...deployable, executor: 'pnpm', siblings: [] },
		])

		expect(markdownTable(['A', 'B'], [['1', '2']])).toEqual([
			'| A | B |',
			'| --- | --- |',
			'| 1 | 2 |',
		])

		expect(renderStandingOutcome('opened', 'main')).toContain(
			'`deployments`',
		)
		expect(renderStandingOutcome('single commit', 'main')).toContain(
			'single commit',
		)
		expect(renderStandingOutcome('nothing between', 'main')).toContain(
			'holds no commit',
		)
		expect(renderStandingOutcome('open', 'main')).toContain('nothing to do')

		const skippedDeployable = {
			name: 'demo-api',
			kind: 'hetzner' as const,
			directory: 'apps/api',
			package: '@nn/api',
		}
		const plan = {
			commit: 'abcdef1234567',
			rows: [
				{ deployable, verdict: NEVER_DEPLOYED },
				{
					deployable: skippedDeployable,
					verdict: {
						deploys: false,
						reason: 'unchanged since 1111111',
					},
				},
			],
			programRevision: '9988776',
		}
		const proposal = renderProposal(plan, 'missing')
		expect(proposal).toContain('standing pull request is missing')
		expect(proposal).toContain(
			'| `demo-web` | worker | `apps/web` | yes | never deployed |',
		)
		expect(proposal).toContain(
			'| `demo-api` | hetzner | `apps/api` | no | unchanged since 1111111 |',
		)
		expect(renderRelease(plan)).toContain('Deploying `abcdef1`')
		expect(
			renderReleased({
				name: 'demo-web',
				url: 'https://demo.nextnode.fr',
				facts: [['Address', 'https://demo.nextnode.fr']],
			}),
		).toContain('### Deployed `demo-web`')

		const fullFacts = stagedWorker({
			kind: 'worker',
			main: 'src/index.ts',
			compatibilityDate: '2026-01-15',
			compatibilityFlags: [],
			assets: { directory: 'dist', options: {} },
			cache: undefined,
			variables: {},
			secrets: [],
			databases: [
				{ binding: 'DB', migrationsDirectory: 'migrations' },
				{ binding: 'CACHE', migrationsDirectory: undefined },
			],
			buckets: [],
			domain: undefined,
			healthPath: '/',
		})
		expect(fullFacts).toEqual([
			['Code', '`src/index.ts` bundled by Wrangler'],
			['Assets', '`dist`'],
			['Migrations of `DB`', '`migrations`'],
		])
		expect(renderBuilt('demo-web', fullFacts)).toContain(
			'Migrations of `DB`',
		)

		const staticOnlyFacts = stagedWorker({
			kind: 'worker',
			main: undefined,
			compatibilityDate: '2026-01-15',
			compatibilityFlags: [],
			assets: { directory: 'dist', options: {} },
			cache: undefined,
			variables: {},
			secrets: [],
			databases: [],
			buckets: [],
			domain: undefined,
			healthPath: '/',
		})
		expect(staticOnlyFacts).toEqual([['Assets', '`dist`']])

		const codeOnlyFacts = stagedWorker({
			kind: 'worker',
			main: 'src/index.ts',
			compatibilityDate: '2026-01-15',
			compatibilityFlags: [],
			assets: undefined,
			cache: undefined,
			variables: {},
			secrets: [],
			databases: [],
			buckets: [],
			domain: undefined,
			healthPath: '/',
		})
		expect(codeOnlyFacts).toEqual([
			['Code', '`src/index.ts` bundled by Wrangler'],
		])

		expect(
			renderJobFailure('build', 'demo-web', new Error('boom')),
		).toContain('was not built')
		expect(renderJobFailure('release', 'demo-web', 'raw error')).toContain(
			'raw error',
		)
	})
})

describe('release policy and rollback failure reporting', () => {
	const previous: ServingRevision = {
		id: 'dep-prev',
		distribution: [
			{ version: 'v1', percentage: 80 },
			{ version: 'v0', percentage: 20 },
		],
	}
	const attempted: AttemptedRelease = {
		commit: 'abcdef1234567890',
		url: 'https://dev.nextnode.fr',
		healthUrl: 'https://dev.nextnode.fr/health',
		version: 'v2',
		deploymentId: 'dep-new',
	}
	const healthFailure: HealthFailure = {
		url: 'https://dev.nextnode.fr/health',
		budgetSeconds: 30,
		lastAnswer: 'HTTP 503',
	}

	it('evaluates health budgets, order-independent traffic distributions, revision formatting, and capped rollback messages', () => {
		expect(healthBudgetMs(false)).toBe(HEALTH_BUDGET_MS)
		expect(healthBudgetMs(true)).toBe(FIRST_ATTACHMENT_HEALTH_BUDGET_MS)
		expect(
			sameDistribution(
				[
					{ version: 'v0', percentage: 20 },
					{ version: 'v1', percentage: 80 },
				],
				previous.distribution,
			),
		).toBe(true)
		expect(
			sameDistribution(
				[
					{ version: 'v1', percentage: 60 },
					{ version: 'v1', percentage: 40 },
				],
				[
					{ version: 'v1', percentage: 40 },
					{ version: 'v1', percentage: 60 },
				],
			),
		).toBe(true)
		expect(
			sameDistribution(
				[{ version: 'v0', percentage: 20 }],
				previous.distribution,
			),
		).toBe(false)
		expect(
			sameDistribution(
				[{ version: 'v1', percentage: 100 }],
				[{ version: 'v2', percentage: 100 }],
			),
		).toBe(false)
		expect(
			sameDistribution(
				[
					{ version: 'v1', percentage: 80 },
					{ version: 'v2', percentage: 20 },
				],
				previous.distribution,
			),
		).toBe(false)
		expect(
			sameDistribution(
				[
					{ version: 'v1', percentage: 70 },
					{ version: 'v0', percentage: 30 },
				],
				previous.distribution,
			),
		).toBe(false)
		expect(
			servesUploadedVersion(
				{
					id: 'dep-new',
					distribution: [{ version: 'v2', percentage: 100 }],
				},
				'v2',
			),
		).toBe(true)
		expect(servesUploadedVersion(previous, 'v1')).toBe(false)
		expect(formatDistributionPlain(previous.distribution)).toBe(
			'v1 (80%), v0 (20%)',
		)
		expect(formatRevision(previous)).toBe(
			'`dep-prev` (`v1` (80%), `v0` (20%))',
		)
		expect(formatRevisionPlain(previous)).toBe(
			'dep-prev (v1 (80%), v0 (20%))',
		)
		expect(
			rollbackMessage('abcdef123456', 'v'.repeat(200)).length,
		).toBeLessThanOrEqual(120)
	})

	it('produces structured ReleaseFailure reports for every rollback outcome', () => {
		const outcomes: readonly RollbackOutcome[] = [
			{ kind: 'no-previous', attempted, healthFailure },
			{
				kind: 'drifted',
				previous,
				attempted,
				observed: {
					id: 'dep-other',
					distribution: [{ version: 'v3', percentage: 100 }],
				},
				healthFailure,
			},
			{
				kind: 'restore-failed',
				previous,
				attempted,
				healthFailure,
				restoreError: 'Cloudflare 500',
			},
			{
				kind: 'restore-unverified',
				previous,
				attempted,
				restoredId: 'dep-rb',
				observed: undefined,
				healthFailure,
			},
			{
				kind: 'restored-health-unavailable',
				previous,
				attempted,
				restored: { id: 'dep-rb', distribution: previous.distribution },
				healthFailure,
				reason: 'the Worker version has no NextNode commit message',
			},
			{
				kind: 'restored-unhealthy',
				previous,
				attempted,
				restored: { id: 'dep-rb', distribution: previous.distribution },
				healthFailure,
				recoveryHealthFailure: {
					...healthFailure,
					lastAnswer: 'HTTP 500',
				},
			},
			{
				kind: 'restored',
				previous,
				attempted,
				restored: { id: 'dep-rb', distribution: previous.distribution },
				healthFailure,
				restoredHealthUrl: 'https://dev.nextnode.fr/previous-health',
				restoredStatus: 200,
			},
		]

		for (const outcome of outcomes) {
			const error = releaseFailure(outcome)
			expect(error.outcome.kind).toBe(outcome.kind)
			if (outcome.kind === 'restored') {
				expect(error.facts).toContainEqual([
					'Restored health',
					'`https://dev.nextnode.fr/previous-health` answered HTTP 200',
				])
			}
			expect(
				error.facts.some(([label]) => label === 'Attempted deployment'),
			).toBe(true)
			expect(error.facts.length).toBeGreaterThanOrEqual(5)
			expect(renderJobFailure('release', 'demo-web', error)).toContain(
				'### `demo-web` was not deployed',
			)
		}

		// When no Cloudflare deployment id was assigned before health failed, omit that fact row.
		const withoutDeploymentId = releaseFailure({
			kind: 'no-previous',
			attempted: { ...attempted, deploymentId: undefined },
			healthFailure,
		})
		expect(
			withoutDeploymentId.facts.some(
				([label]) => label === 'Attempted deployment',
			),
		).toBe(false)
	})
})

describe('platform vault admission, run URLs, and Pulumi CLI pinning', () => {
	it('normalizes valid Infisical tailnet endpoints and rejects off-tailnet or malformed URLs', () => {
		expect(
			decodeVaultConfig({
				url: 'https://Infisical.Tail4df91e.ts.net/api///',
				identity: 'id-1',
				project: 'proj-1',
			}),
		).toEqual({
			api: 'https://infisical.tail4df91e.ts.net/api',
			hostname: 'infisical.tail4df91e.ts.net',
			identity: 'id-1',
			project: 'proj-1',
			environment: VAULT_DEFAULTS.environment,
			audience: VAULT_DEFAULTS.audience,
		})
		expect(
			decodeVaultConfig({
				url: 'https://a.b.ts.net',
				identity: 'id-1',
				project: 'proj-1',
			}),
		).toMatchObject({
			api: 'https://a.b.ts.net/api',
			hostname: 'a.b.ts.net',
		})

		for (const emptyUrl of [undefined, '   ']) {
			expect(() =>
				decodeVaultConfig({
					url: emptyUrl,
					identity: 'id-1',
					project: 'proj-1',
				}),
			).toThrow(/not set/)
		}

		for (const badUrl of [
			'not a valid url',
			'http://infisical.tail4df91e.ts.net',
			'https://infisical.tail4df91e.ts.net:8443',
			'https://user:pass@infisical.tail4df91e.ts.net',
			'https://user@infisical.tail4df91e.ts.net',
			'https://:pass@infisical.tail4df91e.ts.net',
			'https://infisical.tail4df91e.ts.net?x=1',
			'https://infisical.tail4df91e.ts.net#frag',
			'https://evil.example.com',
			'https://sub.infisical.tail4df91e.ts.net',
			'https://infisical.tail4df91e.ts.net.evil.com',
			'https://infisical.tail4df91e.ts.net/v2',
		]) {
			expect(() =>
				decodeVaultConfig({
					url: badUrl,
					identity: 'id-1',
					project: 'proj-1',
				}),
			).toThrow()
		}

		expect(() =>
			decodeVaultConfig({
				url: 'https://infisical.tail4df91e.ts.net',
				identity: 'bad id',
				project: 'proj-1',
			}),
		).toThrow(/whitespace/)
		expect(() =>
			decodeVaultConfig({
				url: 'https://infisical.tail4df91e.ts.net',
				identity: '   ',
				project: 'proj-1',
			}),
		).toThrow(/not set/)
		expect(() =>
			decodeVaultConfig({
				url: 'https://infisical.tail4df91e.ts.net',
				identity: 'id-1',
				project: undefined,
			}),
		).toThrow(/not set/)
	})

	it('verifies the vault hostname against live tailnet peers before OIDC minting', () => {
		const healthyStatus = {
			backendState: 'Running',
			magicDnsEnabled: true,
			magicDnsSuffix: 'tail4df91e.ts.net.',
			peerHostnames: ['Infisical.tail4df91e.ts.net.'],
		}

		expect(tailnetSuffix(healthyStatus)).toBe('tail4df91e.ts.net')
		expect(
			isTailnetPeer('infisical.tail4df91e.ts.net', healthyStatus),
		).toBe(true)
		expect(
			isTailnetPeer('infisical.tail4df91e.ts.net', {
				...healthyStatus,
				backendState: 'Stopped',
			}),
		).toBe(false)
		expect(
			isTailnetPeer('infisical.tail4df91e.ts.net', {
				...healthyStatus,
				magicDnsEnabled: false,
			}),
		).toBe(false)
		expect(isTailnetPeer('other.tail4df91e.ts.net', healthyStatus)).toBe(
			false,
		)

		expect(() =>
			refuseUntrustedTailnetHost(
				'infisical.tail4df91e.ts.net',
				healthyStatus,
			),
		).not.toThrow()

		expect(() =>
			refuseUntrustedTailnetHost('infisical.tail4df91e.ts.net', {
				...healthyStatus,
				backendState: 'Stopped',
			}),
		).toThrow(/Tailscale must be running/)

		expect(() =>
			refuseUntrustedTailnetHost('infisical.tail4df91e.ts.net', {
				...healthyStatus,
				magicDnsEnabled: false,
			}),
		).toThrow(/MagicDNS/)

		expect(() =>
			refuseUntrustedTailnetHost('infisical.tail4df91e.ts.net', {
				...healthyStatus,
				magicDnsEnabled: true,
				magicDnsSuffix: '',
			}),
		).toThrow(/MagicDNS/)

		expect(() =>
			refuseUntrustedTailnetHost('infisical.other.ts.net', healthyStatus),
		).toThrow(/does not belong to the connected tailnet/)

		expect(() =>
			refuseUntrustedTailnetHost(
				'sub.infisical.tail4df91e.ts.net',
				healthyStatus,
			),
		).toThrow(/does not belong to the connected tailnet/)

		expect(() =>
			refuseUntrustedTailnetHost(
				'other.tail4df91e.ts.net',
				healthyStatus,
			),
		).toThrow(/not an accessible peer/)
	})

	it('formats and parses run URLs and pins Pulumi CLI digest', () => {
		const url = runUrl({
			serverUrl: 'https://github.com',
			repository: 'NextNodeSolutions/demo',
			runId: '123456',
		})
		expect(url).toBe(
			'https://github.com/NextNodeSolutions/demo/actions/runs/123456',
		)
		expect(runIdIn(url)).toBe('123456')
		expect(runIdIn(`${url}/attempts/12`)).toBe('123456')
		expect(runIdIn(`${url}/jobs/1`)).toBeUndefined()
		expect(runIdIn(`${url}/attempts/1/extra`)).toBeUndefined()
		expect(
			runIdIn('https://github.com/NextNodeSolutions/demo'),
		).toBeUndefined()

		expect(PULUMI_CLI.sha256).toMatch(/^[0-9a-f]{64}$/)
		expect(unpackPulumi('/tmp/p.tgz', '/tmp/bin')).toEqual({
			program: 'tar',
			args: [
				'--extract',
				'--gzip',
				'--file',
				'/tmp/p.tgz',
				'--directory',
				'/tmp/bin',
				'--strip-components=1',
			],
		})
	})
})
