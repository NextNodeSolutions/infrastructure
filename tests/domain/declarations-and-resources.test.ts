import { describe, expect, it } from 'vitest'

import {
	ARTIFACT,
	bundleEntry,
	imageArchive,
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
import { resolveWorker } from '../../src/domain/nextnode-worker.ts'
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
		expect(decode.number({ port: 8080 }, 'port')).toBe(8080)
		expect(() => decode.number({}, 'port')).toThrow(/port is missing/)
		expect(() => decode.number({ port: '8080' }, 'port')).toThrow(
			/port must be a number/,
		)
		expect(decode.boolean({ enabled: true }, 'enabled')).toBe(true)
		expect(decode.boolean({ enabled: false }, 'enabled')).toBe(false)
		expect(() => decode.boolean({}, 'enabled')).toThrow(
			/enabled is missing/,
		)
		expect(() => decode.boolean({ enabled: 'true' }, 'enabled')).toThrow(
			/enabled must be a boolean/,
		)
		expect(decode.optionalString({}, 'opt')).toBeUndefined()
		expect(() => decode.optionalString({ opt: true }, 'opt')).toThrow(
			/opt must be a string/,
		)
		expect(decode.strings({}, 'flags')).toEqual([])
		expect(() => decode.strings({ flags: 'not-a-list' }, 'flags')).toThrow(
			/flags must be a list/,
		)
		expect(() => decode.strings({ flags: [1] }, 'flags')).toThrow(
			/flags must list strings/,
		)
		expect(decode.recordList([{ id: '1' }], 'items')).toEqual([{ id: '1' }])
		expect(() => decode.recordList('nope', 'items')).toThrow(
			/items must be a list/,
		)
		expect(() => decode.recordList([null], 'items')).toThrow(
			/an entry of items must be a JSON object/,
		)
		expect(decode.records({}, 'entries')).toEqual([])
		expect(decode.records({ entries: [{ a: 1 }] }, 'entries')).toEqual([
			{ a: 1 },
		])
		expect(() =>
			decode.records({ entries: 'not-a-list' }, 'entries'),
		).toThrow(/entries must be a list/)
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
				cache: { enabled: true },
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
		if (declared.kind !== 'worker') throw new Error('expected worker')

		expect(resolveWorker(declared, 'production')).toEqual({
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
			cache: { enabled: true },
			crons: undefined,
			variables: { PUBLIC_ENV: 'prod' },
			secrets: [],
			databases: [
				{ binding: 'DB', migrationsDirectory: 'drizzle/migrations' },
			],
			buckets: [{ binding: 'UPLOADS' }],
			domain: 'app.nextnode.fr',
			www: true,
			healthPath: '/healthz',
			approval: true,
		})
	})

	it('decodes a static-assets-only worker with default health path and a public package', () => {
		const staticWorker = decodeNextnodeToml(
			{
				compatibility_date: '2026-01-15',
				assets: { directory: 'dist' },
				environments: {},
				deploy: {},
			},
			'nextnode.toml',
		)
		if (staticWorker.kind !== 'worker') throw new Error('expected worker')
		expect(resolveWorker(staticWorker, 'production')).toMatchObject({
			kind: 'worker',
			main: undefined,
			cache: undefined,
			domain: undefined,
			healthPath: '/',
			databases: [],
			buckets: [],
			approval: true,
		})

		const cacheDisabledWorker = decodeNextnodeToml(
			{
				main: 'src/index.ts',
				compatibility_date: '2026-01-15',
				cache: { enabled: false },
			},
			'nextnode.toml',
		)
		expect(cacheDisabledWorker).toMatchObject({
			kind: 'worker',
			cache: { enabled: false },
		})

		const singleCharDomainAndBinding = decodeNextnodeToml(
			{
				main: 'src/index.ts',
				compatibility_date: '2026-01-15',
				r2_buckets: [{ binding: 'A' }],
				environments: { production: { domain: 'a.nextnode.com' } },
			},
			'nextnode.toml',
		)
		if (singleCharDomainAndBinding.kind !== 'worker')
			throw new Error('expected worker')
		expect(
			resolveWorker(singleCharDomainAndBinding, 'production'),
		).toMatchObject({
			kind: 'worker',
			domain: 'a.nextnode.com',
			buckets: [{ binding: 'A' }],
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
			{ package: { access: 'public', registry: 'https://evil.example' } },
			{ package: 'not-a-table' },
			{ hetzner: 'not-a-table' },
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
				assets: { directory: 'dist', extra: 'nope' },
			},
			{
				main: 'src/index.ts',
				compatibility_date: '2026-01-15',
				cache: { enabled: true, ttl: 60 },
			},
			{
				main: 'src/index.ts',
				compatibility_date: '2026-01-15',
				cache: { enabled: 'true' },
			},
			{
				main: 'src/index.ts',
				compatibility_date: '2026-01-15',
				cache: {},
			},
			{
				main: 'src/index.ts',
				compatibility_date: '2026-01-15',
				environments: {
					production: { domain: 'app.nextnode.fr', extra: 'nope' },
				},
			},
			{
				main: 'src/index.ts',
				compatibility_date: '2026-01-15',
				deploy: { health: '/healthz', extra: 'nope' },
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

	it('refuses [cache] on a static-assets-only Worker whether enabled is true or false', () => {
		for (const enabled of [true, false]) {
			expect(() =>
				decodeNextnodeToml(
					{
						compatibility_date: '2026-01-15',
						assets: { directory: 'dist' },
						cache: { enabled },
					},
					'nextnode.toml',
				),
			).toThrow(/no code for \[cache\]/)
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

		for (const badDate of ['2026/01/15', 'x2026-01-15', '2026-01-15x']) {
			expect(() =>
				decodeNextnodeToml(
					{ main: 'src/index.ts', compatibility_date: badDate },
					'nextnode.toml',
				),
			).toThrow(/YYYY-MM-DD/)
		}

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

		for (const badDomain of [
			'App.Nextnode.fr',
			'app.nextnode.fr/path',
			`${'a'.repeat(60)}.${'b'.repeat(60)}.${'c'.repeat(60)}.${'d'.repeat(60)}.${'e'.repeat(15)}.fr`,
			`${'a'.repeat(64)}.nextnode.fr`,
			'app.nextnode.a',
			'-app.nextnode.fr',
		]) {
			expect(() =>
				decodeNextnodeToml(
					{
						main: 'src/index.ts',
						compatibility_date: '2026-01-15',
						environments: { production: { domain: badDomain } },
					},
					'nextnode.toml',
				),
			).toThrow(/hostname in lowercase/)
		}

		expect(() =>
			decodeNextnodeToml(
				{
					main: 'src/index.ts',
					compatibility_date: '2026-01-15',
					environments: { preview: { domain: 'stg.nextnode.fr' } },
				},
				'nextnode.toml',
			),
		).toThrow(/does not take preview/)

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
		expect(
			deployableFor(
				{ repository: 'a', directory: '.', package: '' },
				'worker',
			).name,
		).toBe('a')
		expect(
			deployableFor(
				{ repository: 'a'.repeat(63), directory: '.', package: '' },
				'worker',
			).name,
		).toBe('a'.repeat(63))

		const webA = deployableFor(
			{ repository: 'suite', directory: 'apps/a', package: '@a/web' },
			'worker',
		)
		const webB = deployableFor(
			{ repository: 'suite', directory: 'apps/b', package: '@b/web' },
			'worker',
		)
		const api = deployableFor(
			{ repository: 'suite', directory: 'apps/api', package: '@a/api' },
			'hetzner',
		)
		expect(webA.name).toBe('suite-web')
		expect(() => refuseSharedNames([webA, api])).not.toThrow()
		expect(() => refuseSharedNames([webA, webB])).toThrow(Refusal)

		// Scope stripping applies only to a leading @scope/, not an embedded @.
		expect(() =>
			deployableFor(
				{ repository: 'suite', directory: 'apps/x', package: 'x@a/y' },
				'worker',
			),
		).toThrow(/63 at most/)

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
					environment: 'production',
					approval: true,
					directory: 'packages/apps/web',
					package: '@nn/web',
					executor: 'pnpm',
					siblings: [],
				},
				'DEPLOY',
			),
		).toEqual({
			name: 'suite-web',
			kind: 'worker',
			environment: 'production',
			approval: true,
			directory: 'packages/apps/web',
			package: '@nn/web',
			executor: 'pnpm',
			siblings: [],
		})

		expect(
			decodeDeployEntry(
				{
					name: 'suite-api',
					kind: 'hetzner',
					environment: 'dev',
					approval: false,
					directory: '.',
					package: '',
					executor: 'single',
					siblings: [],
				},
				'DEPLOY',
			),
		).toEqual({
			name: 'suite-api',
			kind: 'hetzner',
			environment: 'dev',
			approval: false,
			directory: '.',
			package: '',
			executor: 'single',
			siblings: [],
		})

		for (const badDirectory of [
			'',
			'../escape',
			'apps/../escape',
			'/apps/web',
			'apps/web/',
			'apps/my web',
		]) {
			expect(() =>
				decodeDeployEntry(
					{
						name: 'suite-web',
						kind: 'worker',
						directory: badDirectory,
						package: '@nn/web',
						executor: 'pnpm',
					},
					'DEPLOY',
				),
			).toThrow(
				new Error(
					'DEPLOY: directory must be a path inside the repository',
				),
			)
		}
		expect(() => decodeDeployEntry('not-an-object', 'DEPLOY')).toThrow(
			new Error('DEPLOY: DEPLOY must be a JSON object'),
		)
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

		const unnamedRoot = subjectOf('demo', '.', {
			manifest: {},
			toml: {
				main: 'src/index.ts',
				compatibility_date: '2026-01-15',
			},
		})
		expect(unnamedRoot.deployable).toEqual({
			name: 'demo',
			kind: 'worker',
			environment: 'production',
			approval: true,
			directory: '.',
			package: '',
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
					environment: 'production',
					approval: true,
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
					crons: undefined,
					variables: {},
					secrets: [],
					databases: [],
					buckets: [{ binding: 'CI_STATE' }],
					domain: undefined,
					www: true,
					healthPath: '/',
					approval: true,
				},
			),
		).toThrow(new RegExp(STATE_BUCKET))

		// Derived resource names allow up to 63 characters and refuse 64+.
		const maxBound = resourcePlan(
			{
				name: 'a'.repeat(50),
				kind: 'worker',
				environment: 'production',
				approval: true,
				directory: '.',
				package: 'app',
			},
			{
				kind: 'worker',
				main: 'src/index.ts',
				compatibilityDate: '2026-01-15',
				compatibilityFlags: [],
				assets: undefined,
				cache: undefined,
				crons: undefined,
				variables: {},
				secrets: [],
				databases: [],
				buckets: [{ binding: 'B'.repeat(12) }],
				domain: undefined,
				www: true,
				healthPath: '/',
				approval: true,
			},
		)
		expect(maxBound.buckets[0]?.name.length).toBe(63)
		expect(hasResources(maxBound)).toBe(true)

		expect(() =>
			resourcePlan(
				{
					name: 'a'.repeat(50),
					kind: 'worker',
					environment: 'production',
					approval: true,
					directory: '.',
					package: 'app',
				},
				{
					kind: 'worker',
					main: 'src/index.ts',
					compatibilityDate: '2026-01-15',
					compatibilityFlags: [],
					assets: undefined,
					cache: undefined,
					crons: undefined,
					variables: {},
					secrets: [],
					databases: [],
					buckets: [{ binding: 'B'.repeat(13) }],
					domain: undefined,
					www: true,
					healthPath: '/',
					approval: true,
				},
			),
		).toThrow(/longer than 63 characters/)

		// A Worker may use PG_BACKUPS as a normal R2 binding (only Hetzner+Postgres reserves it).
		expect(
			resourcePlan(
				{
					name: 'demo',
					kind: 'worker',
					environment: 'production',
					approval: true,
					directory: '.',
					package: 'demo',
				},
				{
					kind: 'worker',
					main: 'src/index.ts',
					compatibilityDate: '2026-01-15',
					compatibilityFlags: [],
					assets: undefined,
					cache: undefined,
					crons: undefined,
					variables: {},
					secrets: [],
					databases: [],
					buckets: [{ binding: 'PG_BACKUPS' }],
					domain: undefined,
					www: true,
					healthPath: '/',
					approval: true,
				},
			).buckets,
		).toEqual([{ binding: 'PG_BACKUPS', name: 'demo-pg-backups' }])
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
	it('computes bundle, migration, and image archive artifact paths and generates bundling and release configs', () => {
		expect(bundleEntry('src/server/entry.ts')).toBe('entry.js')
		expect(bundleEntry('src/my.worker.mts')).toBe('my.worker.js')
		expect(migrationsOf('DB')).toBe(`${ARTIFACT.migrations}/DB`)
		expect(imageArchive('api')).toBe(`${ARTIFACT.images}/api.tar`)

		const declaration = {
			kind: 'worker' as const,
			main: 'src/index.ts',
			compatibilityDate: '2026-01-15',
			compatibilityFlags: ['nodejs_compat'],
			assets: { directory: 'dist', options: { binding: 'ASSETS' } },
			cache: { enabled: true },
			crons: undefined,
			variables: { MODE: 'prod' },
			secrets: [],
			databases: [
				{ binding: 'DB', migrationsDirectory: 'migrations' },
				{ binding: 'CACHE_DB', migrationsDirectory: undefined },
			],
			buckets: [{ binding: 'FILES' }],
			domain: 'dev.nextnode.fr',
			www: true,
			healthPath: '/health',
			approval: true,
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
			cache: { enabled: true },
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

		// Cache omitted leaves `cache` absent; cache disabled emits `{ enabled: false }`.
		const withoutCache = releaseConfig({
			...release,
			declaration: { ...declaration, cache: undefined },
		})
		expect('cache' in withoutCache).toBe(false)
		expect(
			releaseConfig({
				...release,
				declaration: { ...declaration, cache: { enabled: false } },
			}),
		).toMatchObject({ cache: { enabled: false } })

		// Static-assets-only worker omits main/no_bundle/find_additional_modules.
		const staticOnly = releaseConfig({
			...release,
			declaration: {
				...declaration,
				main: undefined,
				cache: undefined,
				databases: [],
				buckets: [],
			},
			plan: NO_RESOURCES,
			provisioned: {},
		})
		expect('main' in staticOnly).toBe(false)
		expect('no_bundle' in staticOnly).toBe(false)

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
