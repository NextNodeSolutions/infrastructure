import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import {
	declaringDirectories,
	readCheckout,
} from '../../src/adapters/checkout.ts'
import { takeReleaseCredentials } from '../../src/adapters/vault.ts'
import { decodeAppVaultConfig } from '../../src/domain/app-vault.ts'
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
import type { DeployEnvironment } from '../../src/domain/environment.ts'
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

const PLATFORM_VAULT = {
	url: 'https://vault.example.ts.net',
	project: 'platform-project',
	identity: 'platform-identity',
}
const APP_VAULT = { project: 'app-project', identity: 'app-identity' }
const SHARED_VAULTS = [
	['project', { ...APP_VAULT, project: 'platform-project' }],
	['identity', { ...APP_VAULT, identity: 'platform-identity' }],
	['padded project', { ...APP_VAULT, project: ' platform-project\n' }],
	['padded identity', { ...APP_VAULT, identity: '\tplatform-identity ' }],
] as const
const INCOMPLETE_VAULTS = [
	['project', { ...APP_VAULT, project: '' }],
	['identity', { ...APP_VAULT, identity: '' }],
	['project and identity', { project: '', identity: '' }],
] as const
const SPACED_VAULTS = [
	[
		'NEXTNODE_APP_INFISICAL_PROJECT_ID',
		{ ...APP_VAULT, project: 'app project' },
	],
	[
		'NEXTNODE_APP_INFISICAL_IDENTITY_ID',
		{ ...APP_VAULT, identity: 'app\nidentity' },
	],
] as const
const BLANK_VAULTS = [
	['NEXTNODE_APP_INFISICAL_PROJECT_ID', { ...APP_VAULT, project: ' \t' }],
	['NEXTNODE_APP_INFISICAL_IDENTITY_ID', { ...APP_VAULT, identity: ' \n' }],
] as const
const BOTH_VARIABLES =
	/NEXTNODE_APP_INFISICAL_PROJECT_ID.*NEXTNODE_APP_INFISICAL_IDENTITY_ID/

describe('application vault configuration', () => {
	it('keeps the platform endpoint and takes its own project, identity, environment and audience', () => {
		expect(
			decodeAppVaultConfig(
				PLATFORM_VAULT,
				{ project: ' app-project\n', identity: '\tapp-identity ' },
				'staging',
			),
		).toEqual({
			api: 'https://vault.example.ts.net/api',
			hostname: 'vault.example.ts.net',
			project: 'app-project',
			identity: 'app-identity',
			environment: 'staging',
			audience: 'nextnode-app-deploy',
		})
	})

	it.each([...INCOMPLETE_VAULTS, ['project and identity', {}] as const])(
		'names both variables when the %s is not set',
		(_, app) => {
			expect(() =>
				decodeAppVaultConfig(
					PLATFORM_VAULT,
					{ project: undefined, identity: undefined, ...app },
					'dev',
				),
			).toThrow(BOTH_VARIABLES)
		},
	)

	it.each(SHARED_VAULTS)("refuses the platform's %s", (_, app) => {
		expect(() => decodeAppVaultConfig(PLATFORM_VAULT, app, 'dev')).toThrow(
			/separate repository vault and OIDC identity/,
		)
	})

	it('recognises the platform vault when its own variables carry whitespace', () => {
		const padded = {
			...PLATFORM_VAULT,
			project: ' platform-project ',
			identity: ' platform-identity ',
		}
		for (const [, app] of SHARED_VAULTS)
			expect(() => decodeAppVaultConfig(padded, app, 'dev')).toThrow(
				/separate repository vault and OIDC identity/,
			)
	})

	it.each(SPACED_VAULTS)('refuses whitespace inside %s', (variable, app) => {
		expect(() => decodeAppVaultConfig(PLATFORM_VAULT, app, 'dev')).toThrow(
			`${variable} must not contain whitespace`,
		)
	})

	it.each(BLANK_VAULTS)('refuses a blank %s', (variable, app) => {
		expect(() => decodeAppVaultConfig(PLATFORM_VAULT, app, 'dev')).toThrow(
			`${variable} is not set`,
		)
	})
})

describe.each([
	['organization', 'NextNodeSolutions'],
	['external', 'third-party'],
])('application secrets of an %s repository', (_, owner) => {
	const requests: { readonly url: URL; readonly body: unknown }[] = []

	// A vault that answers every request, so only the program's own refusal stops a release.
	function answer(input: string, init?: RequestInit): Response {
		const url = new URL(input)
		const body: unknown =
			typeof init?.body === 'string' ? JSON.parse(init.body) : undefined
		requests.push({ url, body })
		if (url.hostname === 'github.example')
			return Response.json({ value: 'unit-only-run-token' })
		if (url.pathname.endsWith('/login'))
			return Response.json({ accessToken: 'unit-only-vault-token' })
		return Response.json({
			secret: {
				secretKey: url.pathname.split('/').at(-1),
				environment: url.searchParams.get('environment'),
				workspace: url.searchParams.get('projectId'),
				type: 'shared',
				secretValueHidden: false,
				secretValue: 'unit-only-value',
			},
		})
	}

	function applicationSecrets(
		app: { readonly project: string; readonly identity: string },
		names: readonly string[],
		environment: DeployEnvironment = 'dev',
	): Promise<Readonly<Record<string, string>>> {
		vi.stubEnv('NEXTNODE_APP_INFISICAL_PROJECT_ID', app.project)
		vi.stubEnv('NEXTNODE_APP_INFISICAL_IDENTITY_ID', app.identity)
		return takeReleaseCredentials(
			owner,
			{ url: 'https://github.example/token', token: 'unit-only' },
			true,
		).application(names, environment)
	}

	beforeEach(() => {
		const tools = mkdtempSync(join(tmpdir(), 'nextnode-tailscale-'))
		const status = JSON.stringify({
			BackendState: 'Running',
			CurrentTailnet: {
				MagicDNSEnabled: true,
				MagicDNSSuffix: 'example.ts.net',
			},
			Peer: { vault: { DNSName: 'vault.example.ts.net.' } },
		})
		writeFileSync(
			join(tools, 'tailscale'),
			`#!/bin/sh\necho '${status}'\n`,
			{ mode: 0o755 },
		)
		requests.length = 0
		vi.spyOn(process.stdout, 'write').mockImplementation(() => true)
		vi.stubGlobal('fetch', async (input: string, init?: RequestInit) =>
			answer(input, init),
		)
		vi.stubEnv('PATH', tools)
		vi.stubEnv('NEXTNODE_DEPLOY_INFISICAL_URL', PLATFORM_VAULT.url)
		vi.stubEnv(
			'NEXTNODE_DEPLOY_INFISICAL_PROJECT_ID',
			PLATFORM_VAULT.project,
		)
		vi.stubEnv(
			'NEXTNODE_DEPLOY_INFISICAL_IDENTITY_ID',
			PLATFORM_VAULT.identity,
		)
	})
	afterEach(() => {
		vi.unstubAllEnvs()
		vi.unstubAllGlobals()
		vi.restoreAllMocks()
	})

	it.each([
		['dev', 'dev'],
		['staging', 'staging'],
		['production', 'prod'],
	] as const)(
		"reads %s from the repository's own vault under %s",
		async (environment, vaultEnvironment) => {
			await expect(
				applicationSecrets(APP_VAULT, ['SESSION_KEY'], environment),
			).resolves.toEqual({ SESSION_KEY: 'unit-only-value' })
			const [token, login, secret] = requests
			expect(token?.url.searchParams.get('audience')).toBe(
				'nextnode-app-deploy',
			)
			expect(login?.body).toEqual({
				identityId: 'app-identity',
				jwt: 'unit-only-run-token',
			})
			expect(
				Object.fromEntries(secret?.url.searchParams ?? []),
			).toMatchObject({
				projectId: 'app-project',
				environment: vaultEnvironment,
				secretPath: '/',
				type: 'shared',
				expandSecretReferences: 'false',
				includeImports: 'false',
			})
			expect(requests).toHaveLength(3)
		},
	)

	it.each([
		['set', APP_VAULT],
		['unset', { project: '', identity: '' }],
	])(
		'needs no request without declared names when the pair is %s',
		async (_state, app) => {
			await expect(applicationSecrets(app, [])).resolves.toEqual({})
			expect(requests).toEqual([])
		},
	)

	it.each([
		...INCOMPLETE_VAULTS.map(
			([missing, app]) =>
				[`a missing ${missing}`, app, BOTH_VARIABLES] as const,
		),
		...SHARED_VAULTS.map(
			([shared, app]) =>
				[
					`the platform's ${shared}`,
					app,
					/separate repository vault and OIDC identity/,
				] as const,
		),
		...SPACED_VAULTS.map(
			([variable, app]) =>
				[
					`whitespace inside ${variable}`,
					app,
					`${variable} must not contain whitespace`,
				] as const,
		),
		...BLANK_VAULTS.map(
			([variable, app]) =>
				[`a blank ${variable}`, app, `${variable} is not set`] as const,
		),
	])(
		'refuses %s before requesting an identity token',
		async (_case, app, refusal) => {
			await expect(
				applicationSecrets(app, ['SESSION_KEY']),
			).rejects.toThrow(refusal)
			expect(requests).toEqual([])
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
