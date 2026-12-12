import { describe, expect, it } from 'vitest'

import { callerState, DEPLOY_CALLER } from '../../src/domain/deploy-caller.ts'
import { deployOutputs } from '../../src/domain/deploy-outputs.ts'
import { renderLinksByEnvironment } from '../../src/domain/deploy-summary.ts'
import {
	decodeDeployEnvironment,
	DEPLOY_ENVIRONMENTS,
	DISPATCH_ENVIRONMENTS,
	ENVIRONMENT_SPECS,
	environmentName,
	environmentSetupPlan,
	serverTagsFor,
} from '../../src/domain/environment.ts'
import { assignedVps } from '../../src/domain/hetzner-assignment.ts'
import { linked, linksByEnvironment, linksOf } from '../../src/domain/links.ts'
import { decodeNextnodeToml } from '../../src/domain/nextnode-toml.ts'
import {
	deploys,
	gateReason,
	refuseUnlessDeploying,
	refuseUnlessGatePermits,
} from '../../src/domain/occasion.ts'
import { Refusal } from '../../src/domain/refusal.ts'
import { subjectFor, subjectsOf } from '../../src/domain/subject.ts'

describe('environment catalogue, Tailscale tags, and GitHub environment setup', () => {
	it('maps every environment to its GitHub env, Infisical env, suffix, gate defaults, and Tailscale tags', () => {
		expect(DEPLOY_ENVIRONMENTS).toEqual(['dev', 'staging', 'production'])
		expect(ENVIRONMENT_SPECS.dev).toMatchObject({
			githubEnvironment: 'development',
			vaultEnvironment: 'dev',
			ciTag: 'tag:ci-dev',
			serverTag: 'tag:server-dev',
			suffix: '-dev',
			defaultApproval: false,
			allowsApprovalOptOut: false,
		})
		expect(ENVIRONMENT_SPECS.staging).toMatchObject({
			githubEnvironment: 'staging',
			vaultEnvironment: 'staging',
			ciTag: 'tag:ci-staging',
			serverTag: 'tag:server-staging',
			suffix: '-staging',
			defaultApproval: true,
			allowsApprovalOptOut: false,
		})
		expect(ENVIRONMENT_SPECS.production).toMatchObject({
			githubEnvironment: 'production',
			vaultEnvironment: 'prod',
			ciTag: 'tag:ci-prod',
			serverTag: 'tag:server-prod',
			suffix: '',
			defaultApproval: true,
			allowsApprovalOptOut: true,
		})
		expect(environmentName('canary', 'production')).toBe('canary')
		expect(environmentName('canary', 'dev')).toBe('canary-dev')
		expect(environmentName('canary', 'staging')).toBe('canary-staging')
		expect(decodeDeployEnvironment('dev', 'RELEASE_ENVIRONMENT')).toBe(
			'dev',
		)
		expect(() =>
			decodeDeployEnvironment('preview', 'RELEASE_ENVIRONMENT'),
		).toThrow(/dev, staging, production/)
	})

	it('derives deterministic Tailscale server tags for dedicated and shared multi-environment VPSs', () => {
		expect(serverTagsFor(['production'])).toEqual(['tag:server-prod'])
		expect(serverTagsFor(['production', 'dev', 'production'])).toEqual([
			'tag:server-dev',
			'tag:server-prod',
		])
		expect(serverTagsFor(['staging', 'dev', 'production'])).toEqual([
			'tag:server-dev',
			'tag:server-staging',
			'tag:server-prod',
		])
	})

	it('computes the GitHub environment setup plan and enforces push vs workflow_dispatch release gates', () => {
		expect(DISPATCH_ENVIRONMENTS).toEqual(['staging', 'production'])
		expect(callerState(DEPLOY_CALLER)).toBe('in place')
		expect(DEPLOY_CALLER).toContain('workflow_dispatch:')
		expect(DEPLOY_CALLER).toContain("if: github.event_name == 'push'")

		expect(
			environmentSetupPlan([
				{ environment: 'dev' },
				{ environment: 'staging' },
				{ environment: 'production' },
			]),
		).toEqual([
			{ environment: 'dev', githubEnvironment: 'development' },
			{ environment: 'staging', githubEnvironment: 'staging' },
			{ environment: 'production', githubEnvironment: 'production' },
		])

		expect(
			environmentSetupPlan([
				{ environment: 'production' },
				{ environment: 'production' },
				{ environment: undefined },
			]),
		).toEqual([
			{ environment: 'production', githubEnvironment: 'production' },
		])

		const baseRepo = {
			owner: 'NextNodeSolutions',
			repository: 'canary',
			repositoryId: '1',
			visibility: 'private' as const,
			defaultBranch: 'main',
		}
		const pushMain = {
			...baseRepo,
			trigger: 'push' as const,
			ref: 'refs/heads/main',
			headSha: 'abc1234',
		}
		const dispatchProd = {
			...baseRepo,
			trigger: 'workflow_dispatch' as const,
			ref: 'refs/heads/main',
			headSha: 'abc1234',
			environment: 'production' as const,
		}
		const dispatchBranch = {
			...dispatchProd,
			ref: 'refs/heads/feature',
		}

		expect(deploys(pushMain)).toBe(true)
		expect(deploys(dispatchProd)).toBe(true)
		expect(deploys(dispatchBranch)).toBe(false)
		expect(() => refuseUnlessDeploying(dispatchBranch)).toThrow(
			/Only main deploys/,
		)

		// Push deploys auto targets (dev, production with approval=false) and gates staging/production.
		expect(
			gateReason(pushMain, { environment: 'dev', approval: false }),
		).toBeUndefined()
		expect(
			gateReason(pushMain, {
				environment: 'production',
				approval: false,
			}),
		).toBeUndefined()
		expect(
			gateReason(pushMain, { environment: 'production', approval: true }),
		).toContain('awaits manual dispatch')
		expect(() =>
			refuseUnlessGatePermits(pushMain, {
				name: 'canary',
				environment: 'production',
				approval: true,
			}),
		).toThrow(/refused by release gate/)

		// workflow_dispatch releases only its explicitly selected environment.
		expect(
			gateReason(dispatchProd, {
				environment: 'production',
				approval: true,
			}),
		).toBeUndefined()
		expect(
			gateReason(dispatchProd, { environment: 'dev', approval: false }),
		).toContain('not targeted by this production dispatch')
		expect(() =>
			refuseUnlessGatePermits(dispatchProd, {
				name: 'canary-staging',
				environment: 'staging',
				approval: true,
			}),
		).toThrow(/refused by release gate/)
	})
})

describe('multi-environment Worker and Hetzner declarations', () => {
	it('expands a Worker with opt-in dev/staging, per-env vars, and production approval opt-out', () => {
		const subjects = subjectsOf('canary', '.', {
			manifest: { name: 'canary' },
			toml: {
				main: 'src/worker.ts',
				compatibility_date: '2026-11-01',
				vars: { SHARED: 'yes', LOG_LEVEL: 'info' },
				secrets: { required: ['API_TOKEN'] },
				d1_databases: [{ binding: 'DB' }],
				environments: {
					dev: {
						domain: 'dev.canary.nextnode.fr',
						vars: { LOG_LEVEL: 'debug' },
					},
					staging: {},
					production: {
						domain: 'canary.nextnode.fr',
						approval: false,
					},
				},
			},
		})

		expect(subjects.map(subject => subject.deployable)).toEqual([
			{
				name: 'canary-dev',
				kind: 'worker',
				environment: 'dev',
				approval: false,
				directory: '.',
				package: 'canary',
			},
			{
				name: 'canary-staging',
				kind: 'worker',
				environment: 'staging',
				approval: true,
				directory: '.',
				package: 'canary',
			},
			{
				name: 'canary',
				kind: 'worker',
				environment: 'production',
				approval: false,
				directory: '.',
				package: 'canary',
			},
		])

		const [dev, staging, prod] = subjects
		expect(dev?.resources.databases).toEqual([
			{ binding: 'DB', name: 'canary-dev-db' },
		])
		expect(staging?.resources.databases).toEqual([
			{ binding: 'DB', name: 'canary-staging-db' },
		])
		expect(prod?.resources.databases).toEqual([
			{ binding: 'DB', name: 'canary-db' },
		])
		if (
			dev?.declaration.kind !== 'worker' ||
			staging?.declaration.kind !== 'worker' ||
			prod?.declaration.kind !== 'worker'
		) {
			throw new Error('expected worker declarations')
		}
		expect(dev.declaration.variables).toEqual({
			SHARED: 'yes',
			LOG_LEVEL: 'debug',
		})
		expect(staging.declaration.domain).toBeUndefined()
		expect(prod.declaration.variables).toEqual({
			SHARED: 'yes',
			LOG_LEVEL: 'info',
		})
		expect(prod.declaration.approval).toBe(false)
	})

	it('refuses approval on dev/staging, duplicate domains across environments, and secret shadowing in env vars', () => {
		expect(() =>
			decodeNextnodeToml(
				{
					main: 'src/worker.ts',
					compatibility_date: '2026-11-01',
					environments: { dev: { approval: true } },
				},
				'nextnode.toml',
			),
		).toThrow(Refusal)

		expect(() =>
			decodeNextnodeToml(
				{
					main: 'src/worker.ts',
					compatibility_date: '2026-11-01',
					environments: { staging: { approval: false } },
				},
				'nextnode.toml',
			),
		).toThrow(Refusal)

		expect(() =>
			decodeNextnodeToml(
				{
					main: 'src/worker.ts',
					compatibility_date: '2026-11-01',
					environments: {
						dev: { domain: 'same.nextnode.fr' },
						production: { domain: 'same.nextnode.fr' },
					},
				},
				'nextnode.toml',
			),
		).toThrow(/more than one environment/)

		expect(() =>
			decodeNextnodeToml(
				{
					main: 'src/worker.ts',
					compatibility_date: '2026-11-01',
					secrets: { required: ['API_TOKEN'] },
					environments: {
						dev: { vars: { API_TOKEN: 'nope' } },
					},
				},
				'nextnode.toml',
			),
		).toThrow(/both \[environments\.dev\.vars\] and \[secrets\]/)

		expect(() =>
			subjectFor(
				'canary',
				'.',
				{
					manifest: { name: 'canary' },
					toml: {
						main: 'src/worker.ts',
						compatibility_date: '2026-11-01',
					},
				},
				'dev',
			),
		).toThrow(/does not enable environment dev/)
	})

	it('supports shared multi-environment Hetzner VPSs and refuses unauthorized environments or hostnames', () => {
		const subjects = subjectsOf('canary-hetzner', '.', {
			manifest: { name: 'canary-hetzner' },
			toml: {
				deploy: { vps: 'shared-1', health: '/healthz' },
				r2_buckets: [{ binding: 'MEDIA', public_subdomain: 'cdn' }],
				environments: {
					dev: { domain: 'dev.canary-hetzner.nextnode.fr' },
					staging: {
						vps: 'staging-only',
						domain: 'staging.canary-hetzner.nextnode.fr',
					},
					production: {
						domain: 'canary-hetzner.nextnode.fr',
						approval: false,
					},
				},
				hetzner: { port: 3000, needs: ['r2'] },
			},
		})

		const vpsConfig = {
			'shared-1': {
				environments: ['dev', 'production'],
				location: 'hel1',
				server_type: 'cx23',
				repositories: {
					'1486808688': {
						dev: ['dev.canary-hetzner.nextnode.fr'],
						production: ['canary-hetzner.nextnode.fr'],
					},
				},
			},
			'staging-only': {
				environments: ['staging'],
				location: 'hel1',
				server_type: 'cx23',
				repositories: {
					'1486808688': {
						staging: ['staging.canary-hetzner.nextnode.fr'],
					},
				},
			},
		}

		const [dev, staging, prod] = subjects
		if (
			dev?.declaration.kind !== 'hetzner' ||
			staging?.declaration.kind !== 'hetzner' ||
			prod?.declaration.kind !== 'hetzner'
		) {
			throw new Error('expected hetzner declarations')
		}
		const devDeclaration = dev.declaration
		const stagingDeclaration = staging.declaration
		const prodDeclaration = prod.declaration

		expect(dev.deployable.name).toBe('canary-hetzner-dev')
		expect(devDeclaration.buckets[0]?.hostname).toBe(
			'cdn.dev.canary-hetzner.nextnode.fr',
		)
		expect(
			assignedVps(
				vpsConfig,
				'1486808688',
				dev.deployable,
				devDeclaration,
			),
		).toEqual({
			id: 'shared-1',
			name: 'nextnode-vps-shared-1',
			environments: ['dev', 'production'],
			location: 'hel1',
			serverType: 'cx23',
		})
		expect(
			assignedVps(
				vpsConfig,
				'1486808688',
				prod.deployable,
				prodDeclaration,
			),
		).toEqual({
			id: 'shared-1',
			name: 'nextnode-vps-shared-1',
			environments: ['dev', 'production'],
			location: 'hel1',
			serverType: 'cx23',
		})
		expect(
			assignedVps(
				vpsConfig,
				'1486808688',
				staging.deployable,
				stagingDeclaration,
			).environments,
		).toEqual(['staging'])

		// Staging cannot target the dev+production shared VPS.
		expect(() =>
			assignedVps(vpsConfig, '1486808688', staging.deployable, {
				...stagingDeclaration,
				vps: 'shared-1',
			}),
		).toThrow(/and not staging/)

		// Dev cannot claim the production hostname even on the shared VPS.
		expect(() =>
			assignedVps(vpsConfig, '1486808688', dev.deployable, {
				...devDeclaration,
				hostname: 'canary-hetzner.nextnode.fr',
			}),
		).toThrow(/not assigned to this repository for dev/)
	})

	it('isolates workspace inter-app links per environment and routes deploy outputs into per-env release matrices', () => {
		const web = subjectsOf('suite', 'apps/web', {
			manifest: { name: '@suite/web' },
			toml: {
				main: 'src/worker.ts',
				compatibility_date: '2026-11-01',
				environments: {
					dev: { domain: 'dev.web.nextnode.fr' },
					production: { domain: 'web.nextnode.fr' },
				},
			},
		})
		const api = subjectsOf('suite', 'apps/api', {
			manifest: { name: '@suite/api' },
			toml: {
				main: 'src/worker.ts',
				compatibility_date: '2026-11-01',
				environments: {
					dev: { domain: 'dev.api.nextnode.fr' },
					production: { domain: 'api.nextnode.fr' },
				},
			},
		})
		const prodOnly = subjectsOf('suite', 'apps/admin', {
			manifest: { name: '@suite/admin' },
			toml: {
				main: 'src/worker.ts',
				compatibility_date: '2026-11-01',
				environments: {
					production: { domain: 'admin.nextnode.fr' },
				},
			},
		})

		const all = [...web, ...api, ...prodOnly]
		expect(linksOf(all, 'dev')).toEqual({
			WEB_URL: 'https://dev.web.nextnode.fr',
			API_URL: 'https://dev.api.nextnode.fr',
		})
		expect(linksOf(all, 'production')).toEqual({
			WEB_URL: 'https://web.nextnode.fr',
			API_URL: 'https://api.nextnode.fr',
			ADMIN_URL: 'https://admin.nextnode.fr',
		})

		const grouped = linksByEnvironment(all)
		expect(renderLinksByEnvironment(grouped)).toContain(
			'| dev | `API_URL` | https://dev.api.nextnode.fr |',
		)
		const [devWeb] = web
		if (!devWeb) throw new Error('expected dev web')
		const linkedDev = linked(devWeb, grouped.dev ?? {})
		if (linkedDev.declaration.kind !== 'worker')
			throw new Error('expected worker')
		expect(linkedDev.declaration.variables).toEqual({
			WEB_URL: 'https://dev.web.nextnode.fr',
			API_URL: 'https://dev.api.nextnode.fr',
		})

		const outputs = deployOutputs({
			toolchain: { pnpmVersion: '10.11.0', nodeMajor: 24 },
			executor: 'pnpm',
			deployables: all.map(subject => subject.deployable),
			declared: ['apps/web', 'apps/api', 'apps/admin'],
		})
		expect(JSON.parse(outputs.release_dev)).toHaveLength(2)
		expect(JSON.parse(outputs.release_staging)).toHaveLength(0)
		expect(JSON.parse(outputs.release_production)).toHaveLength(3)
		expect(JSON.parse(outputs.builds)).toHaveLength(5)
	})
})
