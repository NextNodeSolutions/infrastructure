import { describe, expect, it } from 'vitest'

import { assignedTarget } from '../../src/commands/hetzner-job.ts'
import { assignedVps } from '../../src/domain/hetzner-assignment.ts'
import { cloudInit } from '../../src/domain/hetzner-bootstrap.ts'
import {
	APP_PROVIDERS,
	CADDY_IMAGE,
	CRANE,
	HETZNER_PROVIDER,
	R2_OBJECT_PERMISSIONS,
	RANDOM_PROVIDER,
	TAILSCALE_ARCHIVE_SHA256,
	TAILSCALE_VERSION,
	VPS_IMAGE,
	VPS_PROGRAM,
	VPS_SSH_COMMAND,
} from '../../src/domain/hetzner-platform.ts'
import {
	hetznerRoute,
	POSTGRES_ADMIN,
	POSTGRES_APP,
} from '../../src/domain/hetzner-release.ts'
import { resolveHetzner } from '../../src/domain/nextnode-hetzner.ts'
import { decodeNextnodeToml } from '../../src/domain/nextnode-toml.ts'
import { hetznerOwnershipOf } from '../../src/domain/ownership.ts'
import { STATE_BUCKET } from '../../src/domain/platform.ts'
import { Refusal } from '../../src/domain/refusal.ts'
import {
	hasResources,
	POSTGRES_BACKUP_BUCKET,
	resourcePlan,
} from '../../src/domain/resources.ts'
import { subjectOf } from '../../src/domain/subject.ts'

import type { HetznerDeclaration } from '../../src/domain/declaration.ts'

type CloudInitFile = {
	readonly permissions: string
	readonly content: string
}

function cloudInitFile(
	files: ReadonlyMap<string, CloudInitFile>,
	path: string,
): CloudInitFile {
	const entry = files.get(path)
	if (!entry) throw new Error(`missing cloud-init file ${path}`)
	return entry
}

function readCloudInitFiles(
	parsed: unknown,
): ReadonlyMap<string, CloudInitFile> {
	if (
		typeof parsed !== 'object' ||
		parsed === null ||
		!('write_files' in parsed) ||
		!Array.isArray(parsed.write_files)
	) {
		throw new Error('expected write_files array in cloud-init config')
	}
	const files = new Map<string, CloudInitFile>()
	for (const entry of parsed.write_files) {
		if (
			typeof entry === 'object' &&
			entry !== null &&
			'path' in entry &&
			'permissions' in entry &&
			'content' in entry &&
			typeof entry.path === 'string' &&
			typeof entry.permissions === 'string' &&
			typeof entry.content === 'string'
		) {
			files.set(entry.path, {
				permissions: entry.permissions,
				content: entry.content,
			})
		}
	}
	return files
}

function decodeHetznerDeclaration(
	toml: unknown,
	file = 'nextnode.toml',
): HetznerDeclaration {
	const declared = decodeNextnodeToml(toml, file)
	expect(declared.kind).toBe('hetzner')
	if (declared.kind !== 'hetzner') {
		throw new Error('expected hetzner declaration')
	}
	const production = resolveHetzner(declared, 'production')
	if (!production) {
		throw new Error('expected production hetzner declaration')
	}
	return production
}

describe('Hetzner nextnode.toml declarations and service graph', () => {
	it('decodes single-service shorthand with platform defaults and optional Postgres and R2', () => {
		const minimal = decodeHetznerDeclaration({
			deploy: { vps: 'vps-1' },
			environments: { production: { domain: 'app.nextnode.fr' } },
			hetzner: { port: 3000 },
		})

		expect(minimal).toEqual({
			kind: 'hetzner',
			vps: 'vps-1',
			hostname: 'app.nextnode.fr',
			www: true,
			services: [
				{
					name: 'app',
					context: '.',
					dockerfile: './Dockerfile',
					port: 3000,
					healthPath: '/',
					route: { hostname: 'app.nextnode.fr' },
					dependsOn: [],
					secrets: [],
					generatedSecrets: [],
					needsR2: false,
					needsPostgres: false,
				},
			],
			postgres: undefined,
			buckets: [],
			variables: {},
			approval: true,
		})

		const fullSingle = decodeHetznerDeclaration({
			deploy: { vps: 'a', health: '/healthz' },
			environments: { production: { domain: 'shop.nextnode.fr' } },
			vars: { NODE_ENV: 'production', APP_NAME: 'shop' },
			r2_buckets: [
				{ binding: 'MEDIA', public_subdomain: 'cdn' },
				{ binding: 'PRIVATE_FILES' },
				{ binding: 'PRIVATE_ARCHIVE' },
			],
			hetzner: {
				context: 'services/app',
				dockerfile: 'services/app/Dockerfile.prod',
				port: 1,
				secrets: ['STRIPE_KEY'],
				generated_secrets: ['SESSION_SECRET'],
				needs: ['r2', 'postgres'],
				postgres: {},
			},
		})

		expect(fullSingle).toEqual({
			kind: 'hetzner',
			vps: 'a',
			hostname: 'shop.nextnode.fr',
			www: true,
			services: [
				{
					name: 'app',
					context: 'services/app',
					dockerfile: 'services/app/Dockerfile.prod',
					port: 1,
					healthPath: '/healthz',
					route: { hostname: 'shop.nextnode.fr' },
					dependsOn: [],
					secrets: ['STRIPE_KEY'],
					generatedSecrets: ['SESSION_SECRET'],
					needsR2: true,
					needsPostgres: true,
				},
			],
			postgres: { backups: true },
			buckets: [
				{ binding: 'MEDIA', hostname: 'cdn.shop.nextnode.fr' },
				{ binding: 'PRIVATE_FILES', hostname: undefined },
				{ binding: 'PRIVATE_ARCHIVE', hostname: undefined },
			],
			variables: { NODE_ENV: 'production', APP_NAME: 'shop' },
			approval: true,
		})

		const explicitPostgres = decodeHetznerDeclaration({
			deploy: { vps: 'a'.repeat(31) },
			environments: { production: { domain: 'db.nextnode.fr' } },
			hetzner: {
				port: 65535,
				postgres: { version: 18, backups: false },
			},
		})
		expect(explicitPostgres.postgres).toEqual({ backups: false })
		expect(explicitPostgres.services[0]?.port).toBe(65535)
	})

	it('decodes multi-service declarations in topological dependency order and handles exposed, subdomain, and internal services', () => {
		const multi = decodeHetznerDeclaration({
			deploy: { vps: 'shared-1', health: '/health' },
			environments: { production: { domain: 'portal.nextnode.fr' } },
			r2_buckets: [{ binding: 'UPLOADS', public_subdomain: 'v1.files' }],
			hetzner: {
				postgres: { version: 18 },
				services: {
					web: {
						port: 3000,
						depends_on: ['api'],
						health: '/web-health',
					},
					api: {
						port: 4000,
						subdomain: 'api',
						expose: true,
						depends_on: ['worker'],
						needs: ['postgres', 'r2'],
					},
					worker: {
						port: 5000,
						expose: false,
						needs: ['postgres'],
						secrets: ['R2_EXTERNAL_TOKEN'],
					},
				},
			},
		})

		expect(multi.services.map(service => service.name)).toEqual([
			'worker',
			'api',
			'web',
		])
		expect(multi.services[0]).toMatchObject({
			name: 'worker',
			route: undefined,
			healthPath: '/health',
			needsPostgres: true,
			needsR2: false,
			secrets: ['R2_EXTERNAL_TOKEN'],
		})
		expect(multi.services[1]).toMatchObject({
			name: 'api',
			route: { hostname: 'api.portal.nextnode.fr' },
			dependsOn: ['worker'],
			needsPostgres: true,
			needsR2: true,
		})
		expect(multi.services[2]).toMatchObject({
			name: 'web',
			route: { hostname: 'portal.nextnode.fr' },
			healthPath: '/web-health',
			dependsOn: ['api'],
			needsPostgres: false,
			needsR2: false,
		})
		expect(multi.buckets).toEqual([
			{ binding: 'UPLOADS', hostname: 'v1.files.portal.nextnode.fr' },
		])

		const exactMaxSubdomain = [
			'a'.repeat(30),
			'b'.repeat(30),
			'c'.repeat(30),
			'd'.repeat(30),
			'e'.repeat(30),
			'f'.repeat(30),
			'g'.repeat(30),
			'h'.repeat(20),
		].join('.')
		const exactLengthBoundary = decodeHetznerDeclaration({
			deploy: { vps: 'vps-1' },
			environments: { production: { domain: 'app.nextnode.fr' } },
			hetzner: {
				services: {
					worker: { port: 5000, expose: false },
					api: {
						port: 4000,
						subdomain: exactMaxSubdomain,
						depends_on: ['worker'],
					},
					web: { port: 3000, depends_on: ['api'] },
				},
			},
		})
		expect(
			exactLengthBoundary.services.map(service => service.name),
		).toEqual(['worker', 'api', 'web'])
		expect(exactLengthBoundary.services[1]?.route?.hostname.length).toBe(
			253,
		)
	})

	it('refuses invalid placement, ports, health paths, service names, dependency graphs, and unknown keys', () => {
		const validBase = {
			deploy: { vps: 'vps-1' },
			environments: { production: { domain: 'app.nextnode.fr' } },
			hetzner: { port: 3000 },
		}

		for (const invalid of [
			// Mixing Worker keys with [hetzner]
			{ ...validBase, compatibility_date: '2026-01-15' },
			{ ...validBase, main: 'src/index.ts' },
			// Missing or malformed deploy / vps / domain
			{
				environments: validBase.environments,
				hetzner: validBase.hetzner,
			},
			{
				...validBase,
				deploy: { vps: 'vps-1', extra: true },
			},
			{ ...validBase, deploy: { vps: 'VPS-1' } },
			{ ...validBase, deploy: { vps: '-vps' } },
			{ ...validBase, deploy: { vps: 'vps-' } },
			{ ...validBase, deploy: { vps: 'a'.repeat(32) } },
			{ deploy: { vps: 'vps-1' }, hetzner: { port: 3000 } },
			// Invalid health paths
			{ ...validBase, deploy: { vps: 'vps-1', health: 'health' } },
			{ ...validBase, deploy: { vps: 'vps-1', health: '//evil' } },
			{ ...validBase, deploy: { vps: 'vps-1', health: '/bad path' } },
			{ ...validBase, deploy: { vps: 'vps-1', health: '/bad#frag' } },
			{ ...validBase, deploy: { vps: 'vps-1', health: '/bad\\slash' } },
			// Invalid ports
			{ ...validBase, hetzner: { port: 0 } },
			{ ...validBase, hetzner: { port: 65536 } },
			{ ...validBase, hetzner: { port: 3000.5 } },
			{ ...validBase, hetzner: { port: '3000' } },
			// Path traversal in context / dockerfile
			{ ...validBase, hetzner: { port: 3000, context: '../outside' } },
			{
				...validBase,
				hetzner: { port: 3000, dockerfile: '/etc/passwd' },
			},
			// Unknown keys inside [hetzner] or mixing shorthand keys with [hetzner.services]
			{ ...validBase, hetzner: { port: 3000, unknown_key: 1 } },
			{
				...validBase,
				hetzner: {
					port: 3000,
					services: { web: { port: 3000 } },
				},
			},
			// Reserved or invalid service names
			{
				...validBase,
				hetzner: { services: { postgres: { port: 3000 } } },
			},
			{
				...validBase,
				hetzner: { services: { caddy: { port: 3000 } } },
			},
			{
				...validBase,
				hetzner: { services: { WebApp: { port: 3000 } } },
			},
			// Non-boolean expose or subdomain on unexposed service
			{ ...validBase, hetzner: { port: 3000, expose: 'yes' } },
			{
				...validBase,
				hetzner: {
					services: {
						web: { port: 3000 },
						bg: { port: 4000, expose: false, subdomain: 'bg' },
					},
				},
			},
			// Invalid subdomain or qualified hostname > 253 chars (254 chars refused)
			{
				...validBase,
				hetzner: {
					services: {
						web: { port: 3000 },
						api: { port: 4000, subdomain: 'Bad_Sub' },
					},
				},
			},
			{
				...validBase,
				hetzner: {
					services: {
						web: { port: 3000 },
						api: {
							port: 4000,
							subdomain: [
								'a'.repeat(30),
								'b'.repeat(30),
								'c'.repeat(30),
								'd'.repeat(30),
								'e'.repeat(30),
								'f'.repeat(30),
								'g'.repeat(30),
								'h'.repeat(21),
							].join('.'),
						},
					},
				},
			},
			// Duplicate depends_on
			{
				...validBase,
				hetzner: {
					services: {
						web: { port: 3000, depends_on: ['api', 'api'] },
						api: { port: 4000, expose: false },
					},
				},
			},
			// Invalid postgres options
			{
				...validBase,
				hetzner: { port: 3000, postgres: { version: 17 } },
			},
			{
				...validBase,
				hetzner: { port: 3000, postgres: { backups: 'yes' } },
			},
			{
				...validBase,
				hetzner: { port: 3000, postgres: { extra: 1 } },
			},
			// Invalid bucket entry or duplicate bindings
			{
				...validBase,
				r2_buckets: [{ binding: 'FILES', bucket_name: 'hijack' }],
			},
			{
				...validBase,
				r2_buckets: [{ binding: 'FILES' }, { binding: 'FILES' }],
			},
		]) {
			expect(() => decodeNextnodeToml(invalid, 'nextnode.toml')).toThrow(
				Refusal,
			)
		}

		expect(() =>
			decodeNextnodeToml(
				{
					...validBase,
					hetzner: {
						services: {
							web: { port: 3000, depends_on: ['missing'] },
						},
					},
				},
				'nextnode.toml',
			),
		).toThrow(/must list declared services/)

		expect(() =>
			decodeNextnodeToml(
				{
					...validBase,
					hetzner: {
						services: {
							web: { port: 3000, depends_on: ['api'] },
							api: {
								port: 4000,
								expose: false,
								depends_on: ['web'],
							},
						},
					},
				},
				'nextnode.toml',
			),
		).toThrow(/contains a depends_on cycle/)
	})

	it('enforces route coverage, hostname uniqueness, needs declarations, and runtime env collision guards', () => {
		// No exposed service serves the primary domain
		expect(() =>
			decodeNextnodeToml(
				{
					deploy: { vps: 'vps-1' },
					environments: {
						production: { domain: 'app.nextnode.fr' },
					},
					hetzner: { port: 3000, expose: false },
				},
				'nextnode.toml',
			),
		).toThrow(/must serve environments\.production\.domain/)

		// Duplicate hostname between service subdomain and public R2 bucket
		expect(() =>
			decodeNextnodeToml(
				{
					deploy: { vps: 'vps-1' },
					environments: {
						production: { domain: 'app.nextnode.fr' },
					},
					r2_buckets: [
						{ binding: 'ASSETS', public_subdomain: 'cdn' },
					],
					hetzner: {
						services: {
							web: { port: 3000 },
							cdn: { port: 4000, subdomain: 'cdn' },
						},
					},
				},
				'nextnode.toml',
			),
		).toThrow(/Hetzner hostnames must contain unique values/)

		// Needs without backing resource or unknown / duplicate needs
		const basePlacement = {
			deploy: { vps: 'vps-1' },
			environments: { production: { domain: 'app.nextnode.fr' } },
		}
		for (const badNeeds of [
			{ ...basePlacement, hetzner: { port: 3000, needs: ['r2'] } },
			{ ...basePlacement, hetzner: { port: 3000, needs: ['postgres'] } },
			{ ...basePlacement, hetzner: { port: 3000, needs: ['redis'] } },
			{
				...basePlacement,
				r2_buckets: [{ binding: 'FILES' }],
				hetzner: { port: 3000, needs: ['r2', 'r2'] },
			},
		]) {
			expect(() => decodeNextnodeToml(badNeeds, 'nextnode.toml')).toThrow(
				Refusal,
			)
		}

		// Invalid vars names/NUL bytes, invalid secret names, env name collisions, and reserved platform env vars
		for (const badEnv of [
			{
				...basePlacement,
				vars: { lowercase: '1' },
				hetzner: { port: 3000 },
			},
			{
				...basePlacement,
				vars: { '1BAD': '1' },
				hetzner: { port: 3000 },
			},
			{
				...basePlacement,
				vars: { GOOD: 'has\0nul' },
				hetzner: { port: 3000 },
			},
			{
				...basePlacement,
				hetzner: { port: 3000, secrets: ['bad_name'] },
			},
			{
				...basePlacement,
				hetzner: { port: 3000, generated_secrets: ['BAD-NAME'] },
			},
			{
				...basePlacement,
				vars: { API_KEY: 'v' },
				hetzner: { port: 3000, secrets: ['API_KEY'] },
			},
			{
				...basePlacement,
				hetzner: {
					port: 3000,
					secrets: ['TOKEN'],
					generated_secrets: ['TOKEN'],
				},
			},
			{
				...basePlacement,
				vars: { R2_BUCKET: 'x' },
				r2_buckets: [{ binding: 'FILES' }],
				hetzner: { port: 3000, needs: ['r2'] },
			},
			{
				...basePlacement,
				hetzner: {
					port: 3000,
					secrets: ['DATABASE_URL'],
					postgres: {},
					needs: ['postgres'],
				},
			},
		]) {
			expect(() => decodeNextnodeToml(badEnv, 'nextnode.toml')).toThrow(
				Refusal,
			)
		}

		// DATABASE_URL is allowed when the service does not request platform Postgres
		expect(() =>
			decodeNextnodeToml(
				{
					deploy: { vps: 'vps-1' },
					environments: {
						production: { domain: 'app.nextnode.fr' },
					},
					hetzner: {
						port: 3000,
						secrets: ['DATABASE_URL'],
					},
				},
				'nextnode.toml',
			),
		).not.toThrow()
	})
})

describe('Hetzner assignments, resources, ownership, and Cloudflare proxy routes', () => {
	const vpsConfig = {
		'prod-1': {
			environments: ['production'],
			location: 'fsn1',
			server_type: 'cx23',
			repositories: {
				'42': { production: ['app.nextnode.fr'] },
			},
		},
	}

	it('keeps an external assignment in the repository and release environment namespace', () => {
		const subject = subjectOf('portal', '.', {
			manifest: { name: 'portal' },
			toml: {
				deploy: { vps: 'prod-1' },
				environments: { production: { domain: 'app.nextnode.fr' } },
				hetzner: { port: 3000 },
			},
		})
		if (subject.declaration.kind !== 'hetzner')
			throw new Error('expected hetzner subject')
		const shared = {
			'prod-1': {
				...vpsConfig['prod-1'],
				environments: ['dev', 'production'],
			},
		}
		expect(
			assignedTarget(
				shared,
				{ owner: 'third-party', repositoryId: '42' },
				subject.deployable,
				subject.declaration,
			),
		).toMatchObject({
			id: 'external-42-production-prod-1',
			name: 'nextnode-vps-external-42-production-prod-1',
			environments: ['production'],
		})
		expect(
			assignedTarget(
				shared,
				{ owner: 'NextNodeSolutions', repositoryId: '42' },
				subject.deployable,
				subject.declaration,
			),
		).toMatchObject({
			id: 'prod-1',
			environments: ['dev', 'production'],
		})
	})

	it('resolves authorized VPS assignments and refuses unknown VPS IDs, unauthorized hostnames, or invalid config', () => {
		const subject = subjectOf('portal', 'apps/portal', {
			manifest: { name: '@nn/portal' },
			toml: {
				deploy: { vps: 'prod-1' },
				environments: { production: { domain: 'app.nextnode.fr' } },
				r2_buckets: [{ binding: 'UPLOADS' }],
				hetzner: { port: 3000, postgres: { backups: true } },
			},
		})
		expect(subject.deployable.kind).toBe('hetzner')
		expect(subject.deployable.name).toBe('portal-portal')
		expect(hasResources(subject.resources)).toBe(true)
		expect(subject.resources).toEqual({
			databases: [],
			buckets: [
				{ binding: 'UPLOADS', name: 'portal-portal-uploads' },
				{
					binding: POSTGRES_BACKUP_BUCKET,
					name: 'portal-portal-pg-backups',
				},
			],
		})

		const { declaration } = subject
		if (declaration.kind !== 'hetzner') {
			throw new Error('expected hetzner subject')
		}

		expect(
			assignedVps(vpsConfig, '42', subject.deployable, declaration),
		).toEqual({
			id: 'prod-1',
			name: 'nextnode-vps-prod-1',
			environments: ['production'],
			location: 'fsn1',
			serverType: 'cx23',
		})

		expect(() =>
			assignedVps(vpsConfig, '42', subject.deployable, {
				...declaration,
				vps: 'unknown-vps',
			}),
		).toThrow(Refusal)

		expect(() =>
			assignedVps(vpsConfig, '999', subject.deployable, declaration),
		).toThrow(Refusal)

		expect(() =>
			assignedVps(vpsConfig, '42', subject.deployable, {
				...declaration,
				hostname: 'other.nextnode.fr',
			}),
		).toThrow(Refusal)

		for (const [malformed, expectedMessage] of [
			[
				null,
				'vps-assignments.json: VPS assignments must be a JSON object',
			],
			[
				{
					'prod-1': {
						environments: ['production'],
						location: 'us-east',
						server_type: 'cx23',
						repositories: {
							'42': { production: ['app.nextnode.fr'] },
						},
					},
				},
				'vps-assignments.json: location must be one of fsn1, nbg1, hel1',
			],
			[
				{
					'prod-1': {
						environments: ['production'],
						location: 'fsn1',
						server_type: 'huge99',
						repositories: {
							'42': { production: ['app.nextnode.fr'] },
						},
					},
				},
				'vps-assignments.json: server_type must be one of cx23, cx33, cx43, cpx22, cpx32, cpx42',
			],
			[
				{
					'prod-1': {
						environments: ['production'],
						location: 'fsn1',
						server_type: 'cx23',
						extra: true,
						repositories: {
							'42': { production: ['app.nextnode.fr'] },
						},
					},
				},
				'vps-assignments.json: prod-1 does not take extra. It takes: environments, location, server_type, repositories',
			],
		] as const) {
			expect(() =>
				assignedVps(malformed, '42', subject.deployable, declaration),
			).toThrow(new Error(expectedMessage))
		}
	})

	it('reserves PG_BACKUPS when Postgres is declared, omits backup bucket when backups are disabled, and computes ownership keys', () => {
		const deployable = {
			name: 'portal',
			kind: 'hetzner' as const,
			environment: 'production' as const,
			approval: true,
			directory: '.',
			package: 'portal',
		}

		const withBackupsOff = decodeHetznerDeclaration({
			deploy: { vps: 'prod-1' },
			environments: { production: { domain: 'app.nextnode.fr' } },
			hetzner: { port: 3000, postgres: { backups: false } },
		})
		expect(resourcePlan(deployable, withBackupsOff)).toEqual({
			databases: [],
			buckets: [],
		})

		// Declaring PG_BACKUPS manually beside [hetzner.postgres] is refused even with backups disabled.
		const collidingBackup = decodeHetznerDeclaration({
			deploy: { vps: 'prod-1' },
			environments: { production: { domain: 'app.nextnode.fr' } },
			r2_buckets: [{ binding: POSTGRES_BACKUP_BUCKET }],
			hetzner: { port: 3000, postgres: { backups: false } },
		})
		expect(() => resourcePlan(deployable, collidingBackup)).toThrow(
			/reserved for PostgreSQL backups/,
		)

		// Without Postgres, PG_BACKUPS is not reserved.
		const withoutPostgres = decodeHetznerDeclaration({
			deploy: { vps: 'prod-1' },
			environments: { production: { domain: 'app.nextnode.fr' } },
			r2_buckets: [{ binding: POSTGRES_BACKUP_BUCKET }],
			hetzner: { port: 3000 },
		})
		expect(resourcePlan(deployable, withoutPostgres).buckets).toEqual([
			{ binding: POSTGRES_BACKUP_BUCKET, name: 'portal-pg-backups' },
		])

		// Hetzner bucket bindings also cannot collide with the central CI state bucket.
		const stateCollision = decodeHetznerDeclaration({
			deploy: { vps: 'prod-1' },
			environments: { production: { domain: 'app.nextnode.fr' } },
			r2_buckets: [{ binding: 'CI_STATE' }],
			hetzner: { port: 3000 },
		})
		expect(() =>
			resourcePlan({ ...deployable, name: 'nextnode' }, stateCollision),
		).toThrow(new RegExp(STATE_BUCKET))

		const ownership = hetznerOwnershipOf({
			repositoryId: '42',
			application: 'portal',
			vps: 'prod-1',
			hostnames: ['app.nextnode.fr', 'api.app.nextnode.fr'],
			plan: {
				databases: [],
				buckets: [{ binding: 'UPLOADS', name: 'portal-uploads' }],
			},
		})
		expect(ownership).toEqual({
			placement: {
				owner: 'prod-1',
				keys: ['hetzner/placement/42/portal'],
			},
			application: {
				owner: '42/portal',
				keys: [
					'hetzner/applications/portal',
					'hostnames/app.nextnode.fr',
					'hostnames/api.app.nextnode.fr',
					'r2/portal-uploads',
				],
			},
		})
	})

	it('proxies apex and first-level subdomains and uses dns-only for deeper subdomains', () => {
		const rootZone = { id: 'z1', name: 'nextnode.fr' }
		const subZone = { id: 'z2', name: 'dev.nextnode.fr' }

		expect(hetznerRoute('nextnode.fr', rootZone)).toEqual({
			hostname: 'nextnode.fr',
			zone: rootZone,
			mode: 'proxied',
		})
		expect(hetznerRoute('app.nextnode.fr', rootZone)).toEqual({
			hostname: 'app.nextnode.fr',
			zone: rootZone,
			mode: 'proxied',
		})
		expect(hetznerRoute('api.app.nextnode.fr', rootZone)).toEqual({
			hostname: 'api.app.nextnode.fr',
			zone: rootZone,
			mode: 'dns-only',
		})
		expect(hetznerRoute('api.dev.nextnode.fr', subZone)).toEqual({
			hostname: 'api.dev.nextnode.fr',
			zone: subZone,
			mode: 'proxied',
		})
		expect(POSTGRES_ADMIN).toBe('postgres-admin')
		expect(POSTGRES_APP).toBe('postgres-app')
	})
})

describe('Hetzner cloud-init bootstrap and pinned platform artifacts', () => {
	it('generates hardened cloud-init with pinned Tailscale, Caddy, firewall, sudoers, and backup timer', () => {
		const rendered = cloudInit(
			'nextnode-vps-prod-1',
			'tskey-auth-secret',
			'challenge-token',
			'#!/usr/bin/env python3\nprint("ok")\n',
		)
		expect(rendered.startsWith('#cloud-config\n')).toBe(true)
		expect(rendered.endsWith('\n')).toBe(true)

		const parsed: unknown = JSON.parse(
			rendered.slice('#cloud-config\n'.length),
		)
		expect(parsed).toMatchObject({
			ssh_pwauth: false,
			disable_root: true,
			users: [{ name: 'deploy', shell: '/bin/bash', lock_passwd: true }],
			runcmd: [['/usr/local/sbin/nextnode-init']],
		})

		const fileByPath = readCloudInitFiles(parsed)

		expect(fileByPath.get('/root/nextnode-join')).toEqual({
			permissions: '0600',
			content: 'tskey-auth-secret',
		})
		expect(fileByPath.get('/etc/nextnode-challenge')).toEqual({
			permissions: '0600',
			content: 'challenge-token',
		})
		expect(fileByPath.get('/usr/local/sbin/nextnode-release')).toEqual({
			permissions: '0700',
			content: '#!/usr/bin/env python3\nprint("ok")\n',
		})
		expect(fileByPath.get('/etc/sudoers.d/nextnode-release')).toEqual({
			permissions: '0440',
			content:
				'deploy ALL=(root) NOPASSWD: /usr/local/sbin/nextnode-release ""\n',
		})

		const init = cloudInitFile(fileByPath, '/usr/local/sbin/nextnode-init')
		expect(init.permissions).toBe('0700')
		expect(init.content).toContain(`tailscale_${TAILSCALE_VERSION}_amd64`)
		expect(init.content).toContain(TAILSCALE_ARCHIVE_SHA256)
		expect(init.content).toContain(
			'--hostname=nextnode-vps-prod-1 --ssh --accept-dns=false --auth-key=file:/root/nextnode-join',
		)
		expect(init.content).toContain('rm /root/nextnode-join')
		expect(init.content).toContain(CADDY_IMAGE)
		expect(init.content).toContain('nextnode-backup.timer')
		expect(init.content).toContain('touch /var/lib/nextnode/ready')

		const firewall = cloudInitFile(
			fileByPath,
			'/usr/local/sbin/nextnode-firewall',
		)
		expect(firewall.permissions).toBe('0700')
		expect(firewall.content).toContain('169.254.0.0/16')
		expect(firewall.content).toContain('tailscale0')

		for (const [path, permissions] of [
			['/root/nextnode-caddyfile', '0600'],
			['/etc/apt/nextnode-ubuntu.sources', '0644'],
			['/etc/systemd/system/tailscaled.service', '0644'],
			['/etc/systemd/system/nextnode-firewall.service', '0644'],
			['/etc/systemd/system/nextnode-backup.service', '0644'],
			['/etc/systemd/system/nextnode-backup.timer', '0644'],
		] as const) {
			expect(cloudInitFile(fileByPath, path).permissions).toBe(
				permissions,
			)
		}
	})

	it('pins Hetzner tool archives, images, and Pulumi providers with SHA-256 digests', () => {
		const sha256 = /^[0-9a-f]{64}$/
		expect(TAILSCALE_ARCHIVE_SHA256).toMatch(sha256)
		expect(CADDY_IMAGE).toMatch(/@sha256:[0-9a-f]{64}$/)
		expect(VPS_IMAGE).toMatch(/^\d+$/)
		expect(VPS_PROGRAM).toBe('src/adapters/hetzner-host.py')
		expect(VPS_SSH_COMMAND).toBe('sudo -n /usr/local/sbin/nextnode-release')
		expect(CRANE.url).toMatch(/^https:\/\/github\.com\//)
		expect(CRANE.sha256).toMatch(sha256)
		expect(HETZNER_PROVIDER.sha256).toMatch(sha256)
		expect(RANDOM_PROVIDER.sha256).toMatch(sha256)
		expect(APP_PROVIDERS.map(provider => provider.name)).toEqual([
			'cloudflare',
			'random',
			'tls',
		])
		for (const provider of APP_PROVIDERS) {
			expect(provider.sha256).toMatch(sha256)
		}
		expect(R2_OBJECT_PERMISSIONS).toHaveLength(2)
	})
})
