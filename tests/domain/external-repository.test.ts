import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, describe, expect, it, vi } from 'vitest'

import {
	declaringDirectories,
	readCheckout,
} from '../../src/adapters/checkout.ts'
import { takeReleaseCredentials } from '../../src/adapters/vault.ts'
import {
	EXTERNAL_CALLER,
	deployCaller,
} from '../../src/domain/deploy-caller.ts'
import { environmentSetupPlan } from '../../src/domain/environment.ts'
import { declaresWorkspacePackages } from '../../src/domain/executor.ts'
import {
	externalClaims,
	renderExternalSetup,
} from '../../src/domain/external-setup.ts'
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
const repository = {
	name: 'walid-mos/yasmine',
	id: event.repositoryId,
	ownerId: '42',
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

describe('external repository configuration', () => {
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

describe('external workflow and onboarding', () => {
	it('generates one caller for PR checks, deploy plan, deploy and publishing with separate permissions', () => {
		expect(deployCaller('a-third-party').path).toBe(
			'.github/workflows/nextnode.yml',
		)
		expect(deployCaller('NEXTNODESOLUTIONS').path).toBe(
			'.github/workflows/deploy.yml',
		)
		expect(EXTERNAL_CALLER).toContain(
			'    pull_request:\n        branches: [main]\n        types: [opened, synchronize, reopened, ready_for_review]',
		)
		expect(EXTERNAL_CALLER).toContain('    push:\n        branches: [main]')
		expect(EXTERNAL_CALLER).toContain('    workflow_dispatch:')
		for (const job of ['checks', 'deploy-plan']) {
			expect(EXTERNAL_CALLER).toContain(
				`    ${job}:\n        if: github.event_name == 'pull_request'`,
			)
		}
		expect(EXTERNAL_CALLER).toContain(
			"    deploy:\n        if: github.event_name != 'pull_request'",
		)
		expect(EXTERNAL_CALLER).toContain(
			"    publish-npm:\n        if: github.event_name == 'push'",
		)
		expect(EXTERNAL_CALLER).toContain(
			'            NEXTNODE_APP_SECRETS: ${{ secrets.NEXTNODE_APP_SECRETS }}',
		)
		expect(deployCaller('NextNodeSolutions').content).not.toContain(
			'NEXTNODE_APP_SECRETS',
		)
	})

	it('binds repository identity, event, main, environment and the new caller workflow ref', () => {
		expect(externalClaims(repository, 'dev', 'push')).toEqual({
			sub: 'repo:walid-mos/yasmine:environment:development',
			repository: 'walid-mos/yasmine',
			repository_id: '123456789',
			ref: 'refs/heads/main',
			workflow_ref:
				'walid-mos/yasmine/.github/workflows/nextnode.yml@refs/heads/main',
			job_workflow_ref:
				'NextNodeSolutions/infrastructure/.github/workflows/deploy.yml@refs/heads/main',
			environment: 'development',
			event_name: 'push',
		})
		expect(
			externalClaims(repository, 'production', 'workflow_dispatch', true),
		).toMatchObject({
			sub: 'repo:walid-mos@42/yasmine@123456789:environment:production',
			environment: 'production',
			event_name: 'workflow_dispatch',
		})
		expect(() =>
			externalClaims(
				{ ...repository, name: 'walid-mos/*' },
				'dev',
				'push',
			),
		).toThrow(/exact GitHub repository/)
	})

	it('prints both options with environment claims and application credentials', () => {
		const output = renderExternalSetup(
			repository,
			environmentSetupPlan(subjects.map(({ deployable }) => deployable)),
			subjects,
		).join('\n')
		expect(output).toContain(
			'Infisical platform identity audience: nextnode-deploy',
		)
		expect(output).toContain(
			'Infisical separate app identity audience: nextnode-app-deploy',
		)
		expect(output).toContain('development (main-only)')
		expect(output).toContain('production (main-only)')
		expect(output).toContain('Leave NEXTNODE_DEPLOY_INFISICAL_URL unset.')
		expect(output).toContain('Application secrets: NEXTNODE_APP_SECRETS')
	})
})

describe('release credential sources', () => {
	const identity = { url: 'unused', token: 'unused' }
	afterEach(() => {
		vi.unstubAllEnvs()
		vi.restoreAllMocks()
	})

	it('refuses direct credentials for organization repositories without a vault URL', () => {
		vi.spyOn(process.stdout, 'write').mockImplementation(() => true)
		vi.stubEnv('NEXTNODE_DEPLOY_INFISICAL_URL', '')
		vi.stubEnv('CLOUDFLARE_API_TOKEN', 'unit-only-token')
		expect(() =>
			takeReleaseCredentials('nextnodesolutions', identity, true),
		).toThrow(/NEXTNODE_DEPLOY_INFISICAL_URL is required/)
	})

	it('selects vault mode for an external repository with a URL and surfaces invalid vault configuration', async () => {
		vi.spyOn(process.stdout, 'write').mockImplementation(() => true)
		vi.stubEnv(
			'NEXTNODE_DEPLOY_INFISICAL_URL',
			'https://not-on-a-tailnet.example',
		)
		vi.stubEnv('CLOUDFLARE_API_TOKEN', 'unit-only-token')
		vi.stubEnv('CLOUDFLARE_ACCOUNT_ID', 'unit-only-account')
		const credentials = takeReleaseCredentials(
			'third-party',
			identity,
			true,
		)
		await expect(credentials.cloudflare()).rejects.toThrow(/MagicDNS host/)
	})

	it('uses direct secrets only when the URL is absent, scrubs the environment and masks decoded values', async () => {
		const output = vi
			.spyOn(process.stdout, 'write')
			.mockImplementation(() => true)
		vi.stubEnv('NEXTNODE_DEPLOY_INFISICAL_URL', '')
		vi.stubEnv('CLOUDFLARE_API_TOKEN', 'unit-only-token')
		vi.stubEnv('CLOUDFLARE_ACCOUNT_ID', 'unit-only-account')
		vi.stubEnv('PULUMI_CONFIG_PASSPHRASE', '')
		vi.stubEnv(
			'NEXTNODE_APP_SECRETS',
			'{"APP":"first\\nsecond","EXTRA":"unused","EMPTY":""}',
		)
		const credentials = takeReleaseCredentials(
			'third-party',
			identity,
			true,
		)
		expect(process.env.CLOUDFLARE_API_TOKEN).toBeUndefined()
		expect(process.env.NEXTNODE_APP_SECRETS).toBeUndefined()
		await expect(credentials.cloudflare()).resolves.toEqual({
			cloudflareToken: 'unit-only-token',
			cloudflareAccount: 'unit-only-account',
		})
		await expect(credentials.provisioning()).rejects.toThrow(
			/PULUMI_CONFIG_PASSPHRASE/,
		)
		await expect(credentials.application(['APP'], 'dev')).resolves.toEqual({
			APP: 'first\nsecond',
		})
		expect(output).toHaveBeenCalledWith(
			'::add-mask::first\n::add-mask::second\n',
		)
		await expect(
			credentials.application(['EMPTY'], 'dev'),
		).resolves.toEqual({ EMPTY: '' })
		await expect(
			credentials.application(['MISSING'], 'dev'),
		).rejects.toThrow(/missing the required secret MISSING/)
	})

	it.each(['[]', '{"APP":42}', 'invalid JSON'])(
		'rejects invalid application secrets %s without echoing the payload',
		async raw => {
			vi.spyOn(process.stdout, 'write').mockImplementation(() => true)
			vi.stubEnv('NEXTNODE_DEPLOY_INFISICAL_URL', '')
			vi.stubEnv('NEXTNODE_APP_SECRETS', raw)
			const credentials = takeReleaseCredentials(
				'third-party',
				identity,
				true,
			)
			await expect(
				credentials.application(['APP'], 'dev'),
			).rejects.toThrow(/NEXTNODE_APP_SECRETS/)
		},
	)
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
