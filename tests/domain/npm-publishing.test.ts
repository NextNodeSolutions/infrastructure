import { describe, expect, it } from 'vitest'

import { distTagFor } from '../../src/domain/dist-tag.ts'
import {
	githubRepository,
	listStages,
	listTrust,
	placeholderManifest,
	refuseStagingVersion,
	renderNpmSetup,
	setupIntro,
	setupReport,
	showTrust,
	stagePlaceholder,
	trustDeploy,
	whoAmI,
} from '../../src/domain/npm-setup.ts'
import {
	decodeStageList,
	pendingPlaceholder,
	PLACEHOLDER,
} from '../../src/domain/npm-stage.ts'
import {
	asksForApproval,
	decodeTrustList,
	trustsDeploy,
	untrustedPackage,
} from '../../src/domain/npm-trust.ts'
import {
	listPackedMembers,
	printPackedManifest,
	refuseStrayMembers,
} from '../../src/domain/packed-tarball.ts'
import {
	hasProvenance,
	provenanceStatement,
	STATEMENT_PAYLOAD_TYPE,
} from '../../src/domain/provenance.ts'
import { Refusal } from '../../src/domain/refusal.ts'

describe('distTagFor', () => {
	it('assigns next for prereleases, latest for first, equal, or advancing stable versions, and major line tags for backports', () => {
		expect(distTagFor('1.2.3-rc.1', '1.2.2')).toBe('next')
		expect(distTagFor('0.1.0', undefined)).toBe('latest')
		expect(distTagFor('1.2.3', '1.2.3')).toBe('latest')
		expect(distTagFor('1.2.3+build.42', '1.2.2')).toBe('latest')
		expect(distTagFor('1.2.3', '1.2.2')).toBe('latest')
		expect(distTagFor('10.20.30', '10.20.29')).toBe('latest')
		expect(distTagFor('2.0.0', '1.9.9')).toBe('latest')
		expect(distTagFor('1.9.9', '2.0.0')).toBe('latest-1')
		expect(distTagFor('1.1.9', '1.2.0')).toBe('latest-1')
		expect(distTagFor('1.2.2', '1.2.3')).toBe('latest-1')
		expect(distTagFor('10.20.29', '10.20.30')).toBe('latest-10')
		for (const invalid of [
			'not-a-version',
			'v1.2.3',
			'1.2.3 ',
			'1.2',
			'1.2.3.4',
		]) {
			expect(() => distTagFor(invalid, undefined)).toThrow(
				/major\.minor\.patch/,
			)
		}
	})
})

describe('npm trust, staging, and setup helpers', () => {
	it('decodes array and newline-delimited trust listings and validates trusted deploy workflows', () => {
		expect(decodeTrustList('   ')).toEqual([])

		const ndjson = [
			JSON.stringify({
				type: 'github',
				repository: 'NextNodeSolutions/toolkit',
				file: 'deploy.yml',
				permissions: ['createPackage'],
			}),
			JSON.stringify({
				type: 'github',
				repository: 'NextNodeSolutions/toolkit',
				file: 'deploy.yml',
				environment: 'npm',
				permissions: ['createPackage'],
			}),
			JSON.stringify({
				type: 'gitlab',
				repository: 'NextNodeSolutions/toolkit',
				file: 'deploy.yml',
				permissions: ['createPackage'],
			}),
			JSON.stringify({
				type: 'github',
				repository: 'NextNodeSolutions/toolkit',
				file: 'checks.yml',
				permissions: ['createPackage'],
			}),
			JSON.stringify({
				type: 'github',
				repository: 'NextNodeSolutions/toolkit',
				file: 'deploy.yml',
				permissions: [],
			}),
		].join('\n')

		const [valid, withEnv, nonGitHub, wrongWorkflow, noPermission] =
			decodeTrustList(ndjson)
		expect(valid).toBeDefined()
		expect(withEnv).toBeDefined()
		expect(nonGitHub).toBeDefined()
		expect(wrongWorkflow).toBeDefined()
		expect(noPermission).toBeDefined()
		if (valid && withEnv && nonGitHub && wrongWorkflow && noPermission) {
			expect(trustsDeploy(valid, 'NextNodeSolutions/toolkit')).toBe(true)
			expect(trustsDeploy(valid, 'NextNodeSolutions/other')).toBe(false)
			expect(trustsDeploy(withEnv, 'NextNodeSolutions/toolkit')).toBe(
				false,
			)
			expect(trustsDeploy(nonGitHub, 'NextNodeSolutions/toolkit')).toBe(
				false,
			)
			expect(
				trustsDeploy(wrongWorkflow, 'NextNodeSolutions/toolkit'),
			).toBe(false)
			expect(
				trustsDeploy(noPermission, 'NextNodeSolutions/toolkit'),
			).toBe(false)
		}

		// Embedded `{` inside a JSON string must not split a single trust object.
		const [embeddedBrace] = decodeTrustList(
			JSON.stringify({
				type: 'github',
				repository: 'NextNodeSolutions/toolkit',
				file: 'deploy.yml',
				environment: 'env{1}',
			}),
		)
		expect(embeddedBrace?.environment).toBe('env{1}')

		// Legacy entries without explicit permissions remain trusted for direct publishing.
		const [legacy] = decodeTrustList(
			JSON.stringify([
				{
					type: 'github',
					repository: 'NextNodeSolutions/toolkit',
					file: 'deploy.yml',
				},
			]),
		)
		expect(
			legacy && trustsDeploy(legacy, 'NextNodeSolutions/toolkit'),
		).toBe(true)

		expect(() => decodeTrustList(JSON.stringify([{}]))).toThrow(
			new Error('npm trust list: type is missing'),
		)

		expect(asksForApproval('npm error code EOTP')).toBe(true)
		expect(asksForApproval('npm error code E404')).toBe(false)
		expect(
			untrustedPackage('@nextnode/logger', 403, 'forbidden'),
		).toContain('pnpm setup-npm')
	})

	it('decodes stage listings and detects pending placeholder stages', () => {
		const stages = decodeStageList(
			JSON.stringify([
				{ id: 'st-1', version: '0.1.0', status: 'staged' },
				{ id: 'st-2', version: PLACEHOLDER.version, status: 'staged' },
			]),
		)
		expect(pendingPlaceholder(stages)).toBe('st-2')
		expect(
			pendingPlaceholder([
				{
					id: 'st-3',
					version: PLACEHOLDER.version,
					status: 'published',
				},
			]),
		).toBeUndefined()
		expect(() => decodeStageList(JSON.stringify({ not: 'array' }))).toThrow(
			new Error('npm stage list: the listing must be a list'),
		)
	})

	it('parses GitHub remotes, builds npm setup commands, guards staging versions, and renders setup reports and markdown', () => {
		expect(
			githubRepository('git@github.com:NextNodeSolutions/toolkit.git'),
		).toBe('NextNodeSolutions/toolkit')
		expect(
			githubRepository(
				'ssh://git@github.com:22/NextNodeSolutions/toolkit.git',
			),
		).toBe('NextNodeSolutions/toolkit')
		expect(
			githubRepository('https://github.com/NextNodeSolutions/toolkit/'),
		).toBe('NextNodeSolutions/toolkit')
		for (const badRemote of [
			'git@gitlab.com:NextNodeSolutions/toolkit.git',
			'https://evil.example/github.com/NextNodeSolutions/toolkit',
			'ssh://git@github.com:abc/NextNodeSolutions/toolkit.git',
		]) {
			expect(() => githubRepository(badRemote)).toThrow(
				/not a repository on GitHub/,
			)
		}

		const registry = 'https://registry.npmjs.org'
		expect(whoAmI(registry)).toEqual({
			program: 'npm',
			args: ['whoami', `--registry=${registry}`],
		})
		expect(stagePlaceholder('@nextnode/pkg', registry)).toEqual({
			program: 'npm',
			args: [
				'stage',
				'publish',
				'--access',
				'public',
				'--tag',
				PLACEHOLDER.tag,
				'--ignore-scripts',
				`--@nextnode:registry=${registry}`,
				`--registry=${registry}`,
			],
		})
		expect(stagePlaceholder('plain-pkg', registry)).toEqual({
			program: 'npm',
			args: [
				'stage',
				'publish',
				'--access',
				'public',
				'--tag',
				PLACEHOLDER.tag,
				'--ignore-scripts',
				`--registry=${registry}`,
			],
		})
		expect(listStages('@nextnode/pkg', registry)).toEqual({
			program: 'npm',
			args: [
				'stage',
				'list',
				'@nextnode/pkg',
				'--json',
				`--registry=${registry}`,
			],
		})
		expect(listTrust('@nextnode/pkg', registry)).toEqual({
			program: 'npm',
			args: [
				'trust',
				'list',
				'@nextnode/pkg',
				'--json',
				`--registry=${registry}`,
			],
		})
		expect(showTrust('@nextnode/pkg', registry)).toEqual({
			program: 'npm',
			args: ['trust', 'list', '@nextnode/pkg', `--registry=${registry}`],
		})
		expect(
			trustDeploy('@nextnode/pkg', 'NextNodeSolutions/toolkit', registry),
		).toEqual({
			program: 'npm',
			args: [
				'trust',
				'github',
				'@nextnode/pkg',
				'--file',
				'deploy.yml',
				'--repository',
				'NextNodeSolutions/toolkit',
				'--allow-publish',
				'--yes',
				`--registry=${registry}`,
			],
		})

		expect(
			setupIntro('NextNodeSolutions/toolkit', [
				{ name: '@nn/a', version: '1.0.0' },
				{ name: '@nn/b', version: '2.0.0' },
			]),
		).toBe('npm for NextNodeSolutions/toolkit: @nn/a, @nn/b.')
		expect(setupIntro('NextNodeSolutions/toolkit', [])).toBe(
			'npm for NextNodeSolutions/toolkit: no package is declared.',
		)

		expect(() =>
			refuseStagingVersion({
				name: '@nextnode/pkg',
				version: '0.0.0-stage',
			}),
		).toThrow()
		expect(() =>
			refuseStagingVersion({
				name: '@nextnode/pkg',
				version: PLACEHOLDER.version,
			}),
		).toThrow()
		expect(() =>
			refuseStagingVersion({ name: '@nextnode/pkg', version: '0.1.0' }),
		).not.toThrow()

		expect(
			placeholderManifest('@nextnode/pkg', 'NextNodeSolutions/toolkit'),
		).toMatchObject({
			name: '@nextnode/pkg',
			version: PLACEHOLDER.version,
		})

		const lines = setupReport(
			[
				{
					kind: 'nothing to publish',
					published: { name: '@nn/a', version: '1.0.0' },
				},
				{
					kind: 'trusted already',
					published: { name: '@nn/b', version: '1.1.0' },
				},
				{
					kind: 'trusted now',
					published: { name: '@nn/c', version: '0.1.0' },
					isCreated: true,
				},
				{
					kind: 'trusted now',
					published: { name: '@nn/d', version: '0.2.0' },
					isCreated: false,
				},
			],
			'NextNodeSolutions/toolkit',
			new Date('2026-12-06T12:34:56Z'),
		)
		expect(lines[0]).toContain('on npm already')
		expect(lines[1]).toContain('already trusts')
		expect(lines[2]).toContain(
			"created with npm's public 0.0.0-stage placeholder",
		)
		expect(lines[2]).toContain('2026-12-08 12:34 UTC')
		expect(lines[3]).not.toContain('placeholder')
		expect(lines[3]).toContain(
			'@nn/d: npm now trusts NextNodeSolutions/toolkit deploy.yml.',
		)

		expect(renderNpmSetup('NextNodeSolutions/toolkit', [])).toBe('')
		const listedOnly = renderNpmSetup('NextNodeSolutions/toolkit', [
			{ name: '@nextnode-solutions/logger', registry: 'listed' },
		])
		expect(listedOnly).toContain(
			'| `@nextnode-solutions/logger` | [Open npm settings](<https://www.npmjs.com/package/%40nextnode-solutions/logger/access>) if publisher setup is needed |',
		)
		expect(listedOnly).not.toContain(
			'Create the npm entry and authorize GitHub',
		)

		const unlistedOnly = renderNpmSetup('NextNodeSolutions/toolkit', [
			{ name: '@nextnode-solutions/new-pkg', registry: 'not visible' },
		])
		expect(unlistedOnly).toContain(
			'| `@nextnode-solutions/new-pkg` | Create the npm entry and authorize GitHub with the setup command below |',
		)
		expect(unlistedOnly).not.toContain('Open npm settings')
		expect(unlistedOnly).toContain('pnpm setup-npm')
	})
})

describe('packed tarball validation and SLSA provenance statements', () => {
	it('accepts plain tarballs under package/ and rejects stray, traversing, missing, or duplicate manifests', () => {
		expect(listPackedMembers('/tmp/a.tgz')).toEqual({
			program: 'tar',
			args: ['-tzf', '/tmp/a.tgz'],
		})
		expect(printPackedManifest('/tmp/a.tgz')).toEqual({
			program: 'tar',
			args: ['-xzOf', '/tmp/a.tgz', 'package/package.json'],
		})

		expect(() =>
			refuseStrayMembers(
				'package/\npackage/package.json\npackage/dist/index.js\n',
				'packages/logger/nextnode.toml',
			),
		).not.toThrow()

		// Path outside package/ (1 or 3 stray members list every entry; 4+ summarizes overflow)
		expect(() =>
			refuseStrayMembers(
				'package/package.json\nevil/a\n',
				'nextnode.toml',
			),
		).toThrow(/"evil\/a", so npm/)
		expect(() =>
			refuseStrayMembers(
				'package/package.json\nevil/a\nevil/b\nevil/c\n',
				'nextnode.toml',
			),
		).toThrow(/"evil\/a", "evil\/b", "evil\/c", so npm/)
		expect(() =>
			refuseStrayMembers(
				'package/package.json\nevil/a\nevil/b\nevil/c\nevil/d\n',
				'nextnode.toml',
			),
		).toThrow(/"evil\/a", "evil\/b", "evil\/c" and 1 more/)

		// Traversal segment inside package/
		expect(() =>
			refuseStrayMembers(
				'package/package.json\npackage/../package.json\n',
				'nextnode.toml',
			),
		).toThrow(Refusal)

		// Duplicate package/package.json (last-entry wins hijack)
		expect(() =>
			refuseStrayMembers(
				'package/package.json\npackage/dist/index.js\npackage/package.json\n',
				'nextnode.toml',
			),
		).toThrow(/holds 2 members/)

		// Missing manifest
		expect(() =>
			refuseStrayMembers('package/dist/index.js\n', 'nextnode.toml'),
		).toThrow(/holds 0 members/)
	})

	it('restricts provenance to public repositories and attests both certificate and source commits', () => {
		expect(STATEMENT_PAYLOAD_TYPE).toBe('application/vnd.in-toto+json')
		expect(hasProvenance('public')).toBe(true)
		expect(hasProvenance('private')).toBe(false)
		expect(hasProvenance('internal')).toBe(false)

		const statement = provenanceStatement(
			{
				name: '@nextnode-solutions/logger',
				version: '2.1.0',
				sha512: 'deadbeef',
			},
			{
				serverUrl: 'https://github.com',
				repository: 'NextNodeSolutions/toolkit',
				runId: '42',
				repositoryId: '101',
				repositoryOwnerId: '202',
				workflowRef:
					'NextNodeSolutions/toolkit/.github/workflows/deploy.yml@refs/pull/7/merge',
				eventName: 'pull_request',
				certifiedRef: 'refs/pull/7/merge',
				certifiedSha: 'merge-sha',
				sourceRef: 'refs/heads/main',
				sourceSha: 'source-sha',
				runAttempt: '1',
				runnerEnvironment: 'github-hosted',
			},
		)

		expect(statement).toMatchObject({
			subject: [
				{
					name: 'pkg:npm/%40nextnode-solutions/logger@2.1.0',
					digest: { sha512: 'deadbeef' },
				},
			],
			predicate: {
				buildDefinition: {
					externalParameters: {
						workflow: {
							path: '.github/workflows/deploy.yml',
							ref: 'refs/pull/7/merge',
							repository:
								'https://github.com/NextNodeSolutions/toolkit',
						},
					},
					resolvedDependencies: [
						{
							uri: 'git+https://github.com/NextNodeSolutions/toolkit@refs/pull/7/merge',
							digest: { gitCommit: 'merge-sha' },
						},
						{
							uri: 'git+https://github.com/NextNodeSolutions/toolkit@refs/heads/main',
							digest: { gitCommit: 'source-sha' },
						},
					],
				},
			},
		})

		// Reusable workflow ref outside the package repository stays intact, and unscoped names are not escaped.
		const reusable = provenanceStatement(
			{ name: 'plain-pkg', version: '1.0.0', sha512: 'aa' },
			{
				serverUrl: 'https://github.com',
				repository: 'NextNodeSolutions/toolkit',
				runId: '42',
				repositoryId: '101',
				repositoryOwnerId: '202',
				workflowRef:
					'NextNodeSolutions/infrastructure/.github/workflows/publish-npm.yml@refs/heads/main',
				eventName: 'pull_request',
				certifiedRef: 'refs/pull/7/merge',
				certifiedSha: 'merge-sha',
				sourceRef: 'refs/heads/main',
				sourceSha: 'source-sha',
				runAttempt: '1',
				runnerEnvironment: 'github-hosted',
			},
		)
		expect(reusable).toMatchObject({
			subject: [
				{
					name: 'pkg:npm/plain-pkg@1.0.0',
					digest: { sha512: 'aa' },
				},
			],
			predicate: {
				buildDefinition: {
					externalParameters: {
						workflow: {
							path: 'NextNodeSolutions/infrastructure/.github/workflows/publish-npm.yml',
							ref: 'refs/heads/main',
						},
					},
				},
			},
		})

		expect(() =>
			provenanceStatement(
				{ name: 'pkg', version: '1.0.0', sha512: 'aa' },
				{
					serverUrl: 'https://github.com',
					repository: 'NextNodeSolutions/toolkit',
					runId: '42',
					repositoryId: '101',
					repositoryOwnerId: '202',
					workflowRef: 'missing-at-sign',
					eventName: 'pull_request',
					certifiedRef: 'refs/pull/7/merge',
					certifiedSha: 'merge-sha',
					sourceRef: 'refs/heads/main',
					sourceSha: 'source-sha',
					runAttempt: '1',
					runnerEnvironment: 'github-hosted',
				},
			),
		).toThrow(/GITHUB_WORKFLOW_REF/)
	})
})
