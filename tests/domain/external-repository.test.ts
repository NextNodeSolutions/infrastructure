import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { describe, expect, it } from 'vitest'

import {
	declaringDirectories,
	readCheckout,
} from '../../src/adapters/checkout.ts'
import { environmentSetupPlan } from '../../src/domain/environment.ts'
import { declaresWorkspacePackages } from '../../src/domain/executor.ts'
import {
	externalAdmission,
	findExternalAdmission,
	externalAudiences,
	externalClaims,
	externalTargetReason,
} from '../../src/domain/external-repository.ts'
import { renderExternalSetup } from '../../src/domain/external-setup.ts'
import { ownershipOf } from '../../src/domain/ownership.ts'
import { subjectsOf } from '../../src/domain/subject.ts'
import {
	migratedDatabases,
	releaseConfig,
} from '../../src/domain/wrangler-config.ts'

import type { WorkerDeclaration } from '../../src/domain/declaration.ts'
import type { PushEvent } from '../../src/domain/occasion.ts'
import type { Subject } from '../../src/domain/subject.ts'

const event: PushEvent = {
	owner: 'walid-mos',
	repository: 'yasmine',
	repositoryId: '123456789',
	defaultBranch: 'main',
	visibility: 'private',
	trigger: 'push',
	ref: 'refs/heads/main',
	headSha: '0123456789012345678901234567890123456789',
}
const repository = 'walid-mos/yasmine'
const digest =
	'bcad19336493ab6d510ec56d579b266e20c58cc8dd851dccab2e942f601480d2'
const registry = {
	[event.repositoryId]: {
		repository,
		vaultHostnameSha256: digest,
		workers: {
			'yasmine-dev': {
				environment: 'dev',
				domain: 'dev-ya6ou.nextnode.fr',
			},
			yasmine: { environment: 'production' },
		},
	},
}
const subjects = subjectsOf('yasmine', '.', {
	manifest: { name: 'yasmine' },
	toml: {
		main: 'worker.mjs',
		compatibility_date: '2026-01-01',
		assets: { directory: 'dist' },
		d1_databases: [{ binding: 'DB', migrations_dir: 'migrations' }],
		r2_buckets: [{ binding: 'MEDIA' }],
		secrets: { required: ['VAULT_KEY'] },
		environments: {
			dev: { domain: 'dev-ya6ou.nextnode.fr' },
			production: { approval: true },
		},
		deploy: { health: '/api/vault/status' },
	},
})

function target(
	name: string,
): Subject & { readonly declaration: WorkerDeclaration } {
	const subject = subjects.find(({ deployable }) => deployable.name === name)
	if (subject?.declaration.kind !== 'worker')
		throw new Error(`Missing Worker ${name}`)
	return { ...subject, declaration: subject.declaration }
}

const checkout = (workspaceFile: string): string => {
	const project = mkdtempSync(join(tmpdir(), 'nextnode-checkout-'))
	writeFileSync(
		join(project, 'package.json'),
		JSON.stringify({
			name: 'app',
			packageManager: 'pnpm@10.0.0',
			engines: { node: '>=22' },
		}),
	)
	writeFileSync(join(project, 'nextnode.toml'), '')
	writeFileSync(join(project, 'pnpm-workspace.yaml'), workspaceFile)
	return project
}

describe('external Worker admission', () => {
	it('rejects unknown IDs, renamed repositories and malformed pins', () => {
		expect(() =>
			externalAdmission(registry, {
				...event,
				repositoryId: '987654321',
			}),
		).toThrow(/no platform release admission/)
		expect(() =>
			externalAdmission(registry, { ...event, owner: 'other-owner' }),
		).toThrow(/no platform release admission/)
		expect(() =>
			externalAdmission(
				{
					[event.repositoryId]: {
						repository,
						vaultHostnameSha256: 'bogus',
					},
				},
				event,
			),
		).toThrow(/invalid pinned vault hostname/)
	})

	it('treats an unlisted repository as not admitted but a malformed registry as an error', () => {
		expect(findExternalAdmission(registry, event)?.repository).toBe(
			repository,
		)
		expect(
			findExternalAdmission(registry, { ...event, repositoryId: '42' }),
		).toBeUndefined()
		expect(findExternalAdmission({}, event)).toBeUndefined()
		const malformed = {
			...registry,
			'42': {
				repository: 'someone/else',
				vaultHostnameSha256: 'bogus',
				workers: {},
			},
		}
		expect(() => findExternalAdmission(malformed, event)).toThrow(
			/invalid pinned vault hostname/,
		)
		expect(() =>
			findExternalAdmission(
				{
					...registry,
					'42': {
						repository: 'a/b',
						vaultHostnameSha256: digest,
						workers: {},
						extra: true,
					},
				},
				event,
			),
		).toThrow(/extra/)
		expect(() => findExternalAdmission([], event)).toThrow()
	})

	it('classifies a checkout by the packages key of pnpm-workspace.yaml, not its presence', async () => {
		const settingsOnly = readCheckout(
			checkout(
				'allowBuilds:\n  esbuild: true\nminimumReleaseAge: 1440\n',
			),
		)
		expect(settingsOnly.executor).toBe('single')
		await expect(
			declaringDirectories(settingsOnly, () => Promise.resolve([])),
		).resolves.toEqual(['.'])
		const workspace = readCheckout(
			checkout(
				"packages:\n  - 'apps/*'\nallowBuilds:\n  esbuild: true\n",
			),
		)
		expect(workspace.executor).toBe('pnpm')
		await expect(
			declaringDirectories(workspace, () => Promise.resolve([])),
		).rejects.toThrow(/never at the root/)
		expect(
			declaresWorkspacePackages('# packages:\nx:\n  - packages: y\n'),
		).toBe(false)
		expect(declaresWorkspacePackages('"packages": [a]\n')).toBe(true)
	})

	it('binds the approved hostname to a Worker and its environment', () => {
		const admission = externalAdmission(registry, event)
		const dev = target('yasmine-dev')
		const production = target('yasmine')
		expect(externalTargetReason(admission, 'other', dev)).toMatch(
			/require main/,
		)
		expect(
			externalTargetReason(admission, 'main', {
				...dev,
				deployable: { ...dev.deployable, name: 'yasmine-other' },
			}),
		).toMatch(/approved external Worker names and environments/)
		expect(
			externalTargetReason(admission, 'main', {
				...production,
				declaration: {
					...production.declaration,
					domain: 'dev-ya6ou.nextnode.fr',
				},
			}),
		).toMatch(/approved external Worker hostname/)
		expect(
			externalTargetReason(admission, 'main', {
				...production,
				declaration: { ...production.declaration, approval: false },
			}),
		).toMatch(/require manual dispatch/)
		expect(externalTargetReason(admission, 'main', dev)).toBeUndefined()
		expect(
			externalTargetReason(admission, 'main', production),
		).toBeUndefined()
	})

	it('keeps ownership distinct for the same Worker name across repository IDs', () => {
		const { deployable, declaration, resources } = target('yasmine-dev')
		const reservation = {
			worker: deployable.name,
			hostname: declaration.domain,
			plan: resources,
		}
		expect(
			ownershipOf({ ...reservation, repositoryId: event.repositoryId }),
		).toEqual({
			owner: '123456789/yasmine-dev',
			keys: [
				'workers/yasmine-dev',
				'hostnames/dev-ya6ou.nextnode.fr',
				'd1/yasmine-dev-db',
				'r2/yasmine-dev-media',
			],
		})
		expect(
			ownershipOf({ ...reservation, repositoryId: '987654321' }).owner,
		).toBe('987654321/yasmine-dev')
	})
})

describe('external Worker OIDC and onboarding', () => {
	it('binds exact repository, numeric ID, event, branch, environment and both workflow refs', () => {
		expect(externalClaims(repository, event.repositoryId, 'dev')).toEqual({
			sub: 'repo:walid-mos/yasmine:environment:development',
			repository: 'walid-mos/yasmine',
			repository_id: '123456789',
			ref: 'refs/heads/main',
			workflow_ref:
				'walid-mos/yasmine/.github/workflows/deploy.yml@refs/heads/main',
			job_workflow_ref:
				'NextNodeSolutions/infrastructure/.github/workflows/deploy.yml@refs/heads/main',
			environment: 'development',
			event_name: 'push',
		})
		const production = externalClaims(
			repository,
			event.repositoryId,
			'production',
			'456789123',
		)
		expect(production.sub).toBe(
			'repo:walid-mos@456789123/yasmine@123456789:environment:production',
		)
		expect(production.event_name).toBe('workflow_dispatch')
		expect(() =>
			externalClaims('walid-mos/*', event.repositoryId, 'dev'),
		).toThrow(/exact GitHub repository/)
		expect(externalAudiences(event.repositoryId)).toEqual({
			platform: 'nextnode-deploy-external-123456789',
			app: 'nextnode-app-deploy-external-123456789',
		})
	})

	it('prints required settings for declared environments with separate vaults', () => {
		const setup = renderExternalSetup({
			repository,
			id: event.repositoryId,
			ownerId: '456789123',
			workers: {
				yasmine: { environment: 'production', domain: undefined },
				'yasmine-dev': {
					environment: 'dev',
					domain: 'dev-ya6ou.nextnode.fr',
				},
			},
			environments: environmentSetupPlan(
				subjects.map(({ deployable }) => deployable),
			).map(({ environment, githubEnvironment }) => ({
				environment,
				githubEnvironment,
				hasAppVault: true,
			})),
		}).join('\n')
		expect(setup).toContain(
			'NEXTNODE_DEPLOY_TAILSCALE_DEV_CLIENT_ID, NEXTNODE_DEPLOY_TAILSCALE_PROD_CLIENT_ID, NEXTNODE_DEPLOY_INFISICAL_PROJECT_ID, NEXTNODE_APP_INFISICAL_PROJECT_ID',
		)
		expect(setup).toContain(
			'NEXTNODE_DEPLOY_INFISICAL_IDENTITY_ID, NEXTNODE_APP_INFISICAL_IDENTITY_ID',
		)
		expect(setup).toContain('"dev-ya6ou.nextnode.fr"')
		expect(setup).not.toContain('TAILSCALE_STAGING_CLIENT_ID')
	})
})

it('decodes the external Worker declaration and produces distinct D1/R2 and routing config', () => {
	const dev = target('yasmine-dev')
	const production = target('yasmine')
	expect(dev.declaration.healthPath).toBe('/api/vault/status')
	expect(dev.declaration.secrets).toEqual(['VAULT_KEY'])
	expect(dev.declaration.assets?.directory).toBe('dist')
	expect(production.deployable.approval).toBe(true)
	const release = {
		name: 'yasmine-dev',
		declaration: dev.declaration,
		plan: dev.resources,
		provisioned: { DB: 'database-id' },
		artifact: '/artifact',
	}
	expect(migratedDatabases(release)).toEqual(['yasmine-dev-db'])
	expect(releaseConfig(release)).toMatchObject({
		main: '/artifact/bundle/worker.js',
		assets: { directory: '/artifact/assets' },
		d1_databases: [
			{
				binding: 'DB',
				database_name: 'yasmine-dev-db',
				database_id: 'database-id',
				migrations_dir: '/artifact/migrations/DB',
			},
		],
		r2_buckets: [{ binding: 'MEDIA', bucket_name: 'yasmine-dev-media' }],
		routes: [{ pattern: 'dev-ya6ou.nextnode.fr', custom_domain: true }],
		workers_dev: false,
	})
	expect(
		releaseConfig({
			...release,
			name: 'yasmine',
			declaration: production.declaration,
			plan: production.resources,
		}),
	).toMatchObject({ routes: [], workers_dev: true })
})
