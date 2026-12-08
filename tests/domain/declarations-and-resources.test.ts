import { describe, expect, it } from 'vitest'

import {
	ARTIFACT,
	bundleEntry,
	migrationsOf,
} from '../../src/domain/artifact.ts'
import { decoder } from '../../src/domain/decode.ts'
import {
	decodeDeployEntry,
	deployableFor,
	refuseSharedNames,
} from '../../src/domain/deployable.ts'
import { fileIn, ROOT_DIRECTORY } from '../../src/domain/directory.ts'
import { refuseTakenHostname, zoneFor } from '../../src/domain/hostname.ts'
import { decodeNextnodeToml } from '../../src/domain/nextnode-toml.ts'
import {
	ownershipOf,
	refuseWorkerNotHandedOver,
	withOwner,
	workerClaimKey,
} from '../../src/domain/ownership.ts'
import { STATE_BUCKET } from '../../src/domain/platform.ts'
import { Refusal } from '../../src/domain/refusal.ts'
import {
	hasResources,
	NO_RESOURCES,
	resourcePlan,
} from '../../src/domain/resources.ts'
import { publishedAs, subjectOf } from '../../src/domain/subject.ts'
import {
	bundlingConfig,
	migratedDatabases,
	releaseConfig,
} from '../../src/domain/wrangler-config.ts'

describe('directory and decode primitives', () => {
	it('resolves files relative to root or nested directory', () => {
		expect(fileIn(ROOT_DIRECTORY, 'nextnode.toml')).toBe('nextnode.toml')
		expect(fileIn('apps/web', 'nextnode.toml')).toBe(
			'apps/web/nextnode.toml',
		)
	})

	it('enforces strict types in decoder helpers', () => {
		const decode = decoder(message => new Error(message))
		expect(() => decode.record(null, 'root')).toThrow(
			/must be a JSON object/,
		)
		expect(() => decode.record([], 'root')).toThrow(/must be a JSON object/)
		expect(() => decode.string({}, 'name')).toThrow(/name is missing/)
		expect(() => decode.string({ name: 1 }, 'name')).toThrow(
			/name must be a string/,
		)
		expect(decode.optionalString({}, 'opt')).toBeUndefined()
		expect(() => decode.optionalString({ opt: true }, 'opt')).toThrow(
			/opt must be a string/,
		)
		expect(decode.strings({}, 'flags')).toEqual([])
		expect(() => decode.strings({ flags: [1] }, 'flags')).toThrow(
			/flags must list strings/,
		)
		expect(decode.keysOf({}, 'scripts')).toEqual([])
		expect(
			decode.keysOf({ scripts: { lint: 'oxlint' } }, 'scripts'),
		).toEqual(['lint'])
		expect(() => decode.keysOf({ scripts: [] }, 'scripts')).toThrow(
			/scripts must be a JSON object/,
		)
		expect(decode.stringRecord({ FOO: 'bar' }, 'vars')).toEqual({
			FOO: 'bar',
		})
		expect(() => decode.stringRecord({ FOO: 123 }, 'vars')).toThrow(
			/FOO must be a string/,
		)
		expect(() => decode.onlyKeys({ a: 1, b: 2 }, ['a'], 'section')).toThrow(
			/section does not take b/,
		)
	})
})

describe('decodeNextnodeToml', () => {
	it('decodes a full worker declaration with bindings, assets, vars, domain, and health path', () => {
		const declared = decodeNextnodeToml(
			{
				main: 'src/index.ts',
				compatibility_date: '2026-01-15',
				compatibility_flags: ['nodejs_compat'],
				assets: {
					directory: 'dist/client',
					binding: 'ASSETS',
					not_found_handling: 'single-page-application',
				},
				vars: { PUBLIC_ENV: 'prod' },
				d1_databases: [
					{ binding: 'DB', migrations_dir: 'drizzle/migrations' },
				],
				r2_buckets: [{ binding: 'UPLOADS' }],
				environments: { production: { domain: 'app.nextnode.fr' } },
				deploy: { health: '/healthz' },
			},
			'apps/web/nextnode.toml',
		)

		expect(declared).toEqual({
			kind: 'worker',
			main: 'src/index.ts',
			compatibilityDate: '2026-01-15',
			compatibilityFlags: ['nodejs_compat'],
			assets: {
				directory: 'dist/client',
				options: {
					binding: 'ASSETS',
					not_found_handling: 'single-page-application',
				},
			},
			variables: { PUBLIC_ENV: 'prod' },
			databases: [
				{ binding: 'DB', migrationsDirectory: 'drizzle/migrations' },
			],
			buckets: [{ binding: 'UPLOADS' }],
			domain: 'app.nextnode.fr',
			healthPath: '/healthz',
		})
	})

	it('decodes a static-assets-only worker with default health path and a public package', () => {
		const staticWorker = decodeNextnodeToml(
			{
				compatibility_date: '2026-01-15',
				assets: { directory: 'dist' },
			},
			'nextnode.toml',
		)
		expect(staticWorker).toMatchObject({
			kind: 'worker',
			main: undefined,
			healthPath: '/',
			databases: [],
			buckets: [],
		})

		const pkg = decodeNextnodeToml(
			{ package: { access: 'public' } },
			'packages/logger/nextnode.toml',
		)
		expect(pkg).toEqual({ kind: 'package', access: 'public' })
	})

	it('refuses mixing [package] with worker keys and refuses unknown or platform-owned keys', () => {
		expect(() =>
			decodeNextnodeToml(
				{
					package: { access: 'public' },
					compatibility_date: '2026-01-15',
				},
				'nextnode.toml',
			),
		).toThrow(Refusal)

		for (const forbidden of [
			{
				name: 'hijack',
				main: 'src/index.ts',
				compatibility_date: '2026-01-15',
			},
			{
				account_id: '123',
				main: 'src/index.ts',
				compatibility_date: '2026-01-15',
			},
			{
				routes: ['evil.example.com'],
				main: 'src/index.ts',
				compatibility_date: '2026-01-15',
			},
			{
				main: 'src/index.ts',
				compatibility_date: '2026-01-15',
				d1_databases: [{ binding: 'DB', database_id: 'other-id' }],
			},
			{
				main: 'src/index.ts',
				compatibility_date: '2026-01-15',
				r2_buckets: [{ binding: 'FILES', bucket_name: 'other-bucket' }],
			},
		]) {
			expect(() =>
				decodeNextnodeToml(forbidden, 'nextnode.toml'),
			).toThrow(Refusal)
		}
	})

	it('refuses path traversal, missing entrypoints, bad dates, invalid/duplicate bindings, and bad domains or health paths', () => {
		expect(() =>
			decodeNextnodeToml(
				{ compatibility_date: '2026-01-15' },
				'nextnode.toml',
			),
		).toThrow(/declares nothing to deploy/)

		for (const badPath of [
			'',
			'/etc/passwd',
			'../secret.ts',
			'src\\index.ts',
		]) {
			expect(() =>
				decodeNextnodeToml(
					{ main: badPath, compatibility_date: '2026-01-15' },
					'nextnode.toml',
				),
			).toThrow(/inside the file's directory/)
		}

		expect(() =>
			decodeNextnodeToml(
				{ main: 'src/index.ts', compatibility_date: '2026/01/15' },
				'nextnode.toml',
			),
		).toThrow(/YYYY-MM-DD/)

		expect(() =>
			decodeNextnodeToml(
				{
					main: 'src/index.ts',
					compatibility_date: '2026-01-15',
					d1_databases: [{ binding: 'STORE' }],
					r2_buckets: [{ binding: 'STORE' }],
				},
				'nextnode.toml',
			),
		).toThrow(/declared twice/)

		expect(() =>
			decodeNextnodeToml(
				{
					compatibility_date: '2026-01-15',
					assets: { directory: 'dist' },
					d1_databases: [{ binding: 'DB' }],
				},
				'nextnode.toml',
			),
		).toThrow(/has no code to bind/)

		for (const badBinding of ['db', 'DB_', '1DB', 'DB-1']) {
			expect(() =>
				decodeNextnodeToml(
					{
						main: 'src/index.ts',
						compatibility_date: '2026-01-15',
						r2_buckets: [{ binding: badBinding }],
					},
					'nextnode.toml',
				),
			).toThrow(/binding/)
		}

		expect(() =>
			decodeNextnodeToml(
				{
					main: 'src/index.ts',
					compatibility_date: '2026-01-15',
					environments: { production: { domain: 'App.Nextnode.fr' } },
				},
				'nextnode.toml',
			),
		).toThrow(/hostname in lowercase/)

		expect(() =>
			decodeNextnodeToml(
				{
					main: 'src/index.ts',
					compatibility_date: '2026-01-15',
					environments: { staging: { domain: 'stg.nextnode.fr' } },
				},
				'nextnode.toml',
			),
		).toThrow(/does not take staging/)

		expect(() =>
			decodeNextnodeToml(
				{
					main: 'src/index.ts',
					compatibility_date: '2026-01-15',
					deploy: { health: 'healthz' },
				},
				'nextnode.toml',
			),
		).toThrow(/starts with \//)
	})
})

describe('deployables, subjects, resources, ownership, and hostnames', () => {
	it('derives lowercase deployable names, strips scope for nested packages, and refuses clashes or traversal', () => {
		const root = deployableFor(
			{ repository: 'Demo-App', directory: '.', package: '' },
			'worker',
		)
		expect(root.name).toBe('demo-app')

		const webA = deployableFor(
			{ repository: 'suite', directory: 'apps/a', package: '@a/web' },
			'worker',
		)
		const webB = deployableFor(
			{ repository: 'suite', directory: 'apps/b', package: '@b/web' },
			'worker',
		)
		expect(webA.name).toBe('suite-web')
		expect(() => refuseSharedNames([webA, webB])).toThrow(Refusal)

		expect(() =>
			deployableFor(
				{ repository: 'suite', directory: 'apps/a', package: '' },
				'worker',
			),
		).toThrow(/must have a name/)

		expect(() =>
			deployableFor(
				{
					repository: 'a'.repeat(40),
					directory: 'apps/a',
					package: 'b'.repeat(30),
				},
				'worker',
			),
		).toThrow(/63 at most/)

		expect(
			decodeDeployEntry(
				{
					name: 'suite-web',
					kind: 'worker',
					directory: 'apps/web',
					package: '@nn/web',
					executor: 'pnpm',
				},
				'DEPLOY',
			),
		).toEqual({
			name: 'suite-web',
			kind: 'worker',
			directory: 'apps/web',
			package: '@nn/web',
			executor: 'pnpm',
		})

		expect(() =>
			decodeDeployEntry(
				{
					name: 'suite-web',
					kind: 'worker',
					directory: '../escape',
					package: '@nn/web',
					executor: 'pnpm',
				},
				'DEPLOY',
			),
		).toThrow(/path inside the repository/)
	})

	it('decodes worker and package subjects and enforces resource naming and state bucket isolation', () => {
		const workerSubject = subjectOf('landing', 'apps/web', {
			manifest: { name: '@nextnode/web' },
			toml: {
				main: 'src/worker.ts',
				compatibility_date: '2026-01-15',
				d1_databases: [{ binding: 'APP_DB' }],
				r2_buckets: [{ binding: 'MEDIA' }],
			},
		})
		expect(workerSubject.deployable.name).toBe('landing-web')
		expect(hasResources(workerSubject.resources)).toBe(true)
		expect(workerSubject.resources).toEqual({
			databases: [{ binding: 'APP_DB', name: 'landing-web-app-db' }],
			buckets: [{ binding: 'MEDIA', name: 'landing-web-media' }],
		})

		const pkgSubject = subjectOf('toolkit', 'packages/logger', {
			manifest: { name: '@nextnode-solutions/logger', version: '1.4.0' },
			toml: { package: { access: 'public' } },
		})
		expect(pkgSubject.resources).toEqual(NO_RESOURCES)
		expect(hasResources(pkgSubject.resources)).toBe(false)
		expect(publishedAs(pkgSubject)).toEqual({
			name: '@nextnode-solutions/logger',
			version: '1.4.0',
		})

		const unversionedPkg = subjectOf('toolkit', 'packages/logger', {
			manifest: { name: '@nextnode-solutions/logger' },
			toml: { package: { access: 'public' } },
		})
		expect(() => publishedAs(unversionedPkg)).toThrow(Refusal)

		// Must never allow a project bucket binding to collide with the central CI state bucket.
		expect(() =>
			resourcePlan(
				{
					name: 'nextnode',
					kind: 'worker',
					directory: '.',
					package: 'nextnode',
				},
				{
					kind: 'worker',
					main: 'src/index.ts',
					compatibilityDate: '2026-01-15',
					compatibilityFlags: [],
					assets: undefined,
					cache: undefined,
					variables: {},
					databases: [],
					buckets: [{ binding: 'CI_STATE' }],
					domain: undefined,
					healthPath: '/',
				},
			),
		).toThrow(new RegExp(STATE_BUCKET))
	})

	it('computes persisted ownership reservations and enforces Worker handover tags', () => {
		const ownership = ownershipOf({
			repositoryId: '123456',
			worker: 'landing-web',
			hostname: 'dev.nextnode.fr',
			plan: {
				databases: [{ binding: 'DB', name: 'landing-web-db' }],
				buckets: [{ binding: 'FILES', name: 'landing-web-files' }],
			},
		})
		expect(ownership).toEqual({
			owner: '123456/landing-web',
			keys: [
				workerClaimKey('landing-web'),
				'hostnames/dev.nextnode.fr',
				'd1/landing-web-db',
				'r2/landing-web-files',
			],
		})

		expect(withOwner(['existing'], 'NextNodeSolutions/App')).toEqual([
			'existing',
			'nextnode:repository=nextnodesolutions/app',
		])
		expect(
			withOwner(
				['nextnode:repository=nextnodesolutions/app'],
				'NextNodeSolutions/App',
			),
		).toEqual(['nextnode:repository=nextnodesolutions/app'])

		expect(() =>
			refuseWorkerNotHandedOver(
				{
					worker: 'legacy-worker',
					repository: 'NextNodeSolutions/App',
					tags: ['nextnode:repository=nextnodesolutions/app'],
				},
				'nextnode.toml',
			),
		).not.toThrow()

		expect(() =>
			refuseWorkerNotHandedOver(
				{
					worker: 'legacy-worker',
					repository: 'NextNodeSolutions/App',
					tags: ['nextnode:repository=nextnodesolutions/other'],
				},
				'nextnode.toml',
			),
		).toThrow(Refusal)
	})

	it('selects the longest matching zone and refuses taken hostnames or address records', () => {
		const zones = [
			{ id: 'z1', name: 'nextnode.fr' },
			{ id: 'z2', name: 'dev.nextnode.fr' },
		]
		expect(zoneFor('api.dev.nextnode.fr', zones)?.id).toBe('z2')
		expect(zoneFor('nextnode.fr', zones)?.id).toBe('z1')
		expect(zoneFor('fakenextnode.fr', zones)).toBeUndefined()

		// Already held by the same Worker -> allowed.
		expect(() =>
			refuseTakenHostname(
				{
					hostname: 'dev.nextnode.fr',
					worker: 'landing-web',
					holder: 'landing-web',
					zone: zones[0],
					recordTypes: ['AAAA'],
				},
				'nextnode.toml',
			),
		).not.toThrow()

		// Non-address records (TXT/MX) beside a free hostname -> allowed.
		expect(() =>
			refuseTakenHostname(
				{
					hostname: 'dev.nextnode.fr',
					worker: 'landing-web',
					holder: undefined,
					zone: zones[0],
					recordTypes: ['TXT', 'MX'],
				},
				'nextnode.toml',
			),
		).not.toThrow()

		// Held by another Worker -> refused.
		expect(() =>
			refuseTakenHostname(
				{
					hostname: 'dev.nextnode.fr',
					worker: 'landing-web',
					holder: 'other-worker',
					zone: zones[0],
					recordTypes: [],
				},
				'nextnode.toml',
			),
		).toThrow(/already serves the Worker other-worker/)

		// Missing zone -> refused.
		expect(() =>
			refuseTakenHostname(
				{
					hostname: 'app.other.org',
					worker: 'landing-web',
					holder: undefined,
					zone: undefined,
					recordTypes: [],
				},
				'nextnode.toml',
			),
		).toThrow(/no zone/)

		// Existing A/CNAME record -> refused.
		expect(() =>
			refuseTakenHostname(
				{
					hostname: 'dev.nextnode.fr',
					worker: 'landing-web',
					holder: undefined,
					zone: zones[0],
					recordTypes: ['TXT', 'CNAME'],
				},
				'nextnode.toml',
			),
		).toThrow(/address record \(CNAME\)/)
	})
})

describe('artifact paths and wrangler config generation', () => {
	it('computes bundle and migration artifact paths and generates bundling and release configs', () => {
		expect(bundleEntry('src/server/entry.ts')).toBe('entry.js')
		expect(migrationsOf('DB')).toBe(`${ARTIFACT.migrations}/DB`)

		const declaration = {
			kind: 'worker' as const,
			main: 'src/index.ts',
			compatibilityDate: '2026-01-15',
			compatibilityFlags: ['nodejs_compat'],
			assets: { directory: 'dist', options: { binding: 'ASSETS' } },
			cache: undefined,
			variables: { MODE: 'prod' },
			databases: [
				{ binding: 'DB', migrationsDirectory: 'migrations' },
				{ binding: 'CACHE_DB', migrationsDirectory: undefined },
			],
			buckets: [{ binding: 'FILES' }],
			domain: 'dev.nextnode.fr',
			healthPath: '/health',
		}

		expect(bundlingConfig('app', declaration, 'src/index.ts')).toEqual({
			name: 'app',
			main: 'src/index.ts',
			compatibility_date: '2026-01-15',
			compatibility_flags: ['nodejs_compat'],
		})

		const release = {
			name: 'app',
			declaration,
			plan: {
				databases: [
					{ binding: 'DB', name: 'app-db' },
					{ binding: 'CACHE_DB', name: 'app-cache-db' },
				],
				buckets: [{ binding: 'FILES', name: 'app-files' }],
			},
			provisioned: { DB: 'uuid-1', CACHE_DB: 'uuid-2' },
			artifact: '/tmp/artifact',
		}

		expect(releaseConfig(release)).toEqual({
			name: 'app',
			compatibility_date: '2026-01-15',
			compatibility_flags: ['nodejs_compat'],
			main: '/tmp/artifact/bundle/index.js',
			no_bundle: true,
			find_additional_modules: true,
			assets: { binding: 'ASSETS', directory: '/tmp/artifact/assets' },
			vars: { MODE: 'prod' },
			d1_databases: [
				{
					binding: 'DB',
					database_name: 'app-db',
					database_id: 'uuid-1',
					migrations_dir: '/tmp/artifact/migrations/DB',
				},
				{
					binding: 'CACHE_DB',
					database_name: 'app-cache-db',
					database_id: 'uuid-2',
				},
			],
			r2_buckets: [{ binding: 'FILES', bucket_name: 'app-files' }],
			routes: [{ pattern: 'dev.nextnode.fr', custom_domain: true }],
			workers_dev: false,
			preview_urls: false,
			observability: { enabled: true },
		})

		expect(migratedDatabases(release)).toEqual(['app-db'])

		// Without a custom domain, workers_dev is enabled and routes stay empty.
		expect(
			releaseConfig({
				...release,
				declaration: { ...declaration, domain: undefined },
			}),
		).toMatchObject({ routes: [], workers_dev: true })

		// Missing provisioned database id must fail loudly.
		expect(() =>
			releaseConfig({ ...release, provisioned: { DB: 'uuid-1' } }),
		).toThrow(/CACHE_DB was not provisioned/)
	})
})
