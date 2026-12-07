import { readFileSync } from 'node:fs'
import { join } from 'node:path'

import { scratchDirectory } from '../adapters/artifact-files.ts'
import { accountOf } from '../adapters/cloudflare-api.ts'
import { inGroup } from '../adapters/github.ts'
import { connectVps, deployToVps } from '../adapters/hetzner-ssh.ts'
import { provisionVps } from '../adapters/hetzner.ts'
import { provisionApp } from '../adapters/pulumi-hetzner-app.ts'
import { appSecrets, hetznerCredentials } from '../adapters/vault.ts'
import { short } from '../domain/deploy-selection.ts'
import { VPS_PROGRAM } from '../domain/hetzner-platform.ts'
import { causeOf } from '../domain/refusal.ts'

import { assignedTarget, refuseUnexpectedImages } from './hetzner-job.ts'
import { claimHetznerResources } from './release-hetzner-claims.ts'
import { prepareImages } from './release-hetzner-images.ts'

import type {
	AppProvision,
	AppResources,
	ProvisionedApp,
} from '../adapters/pulumi-hetzner-app.ts'
import type { RawAppVault } from '../adapters/vault.ts'
import type { Fact, Released } from '../domain/deploy-summary.ts'
import type { VpsAssignment } from '../domain/hetzner-assignment.ts'
import type { RuntimeService } from '../domain/hetzner-release.ts'
import type { HetznerSubject } from '../domain/subject.ts'
import type { ReleaseContext } from './deploy-job.ts'

function runtimeServices(
	declaration: HetznerSubject['declaration'],
	app: AppResources,
	external: Readonly<Record<string, string>>,
	images: ReadonlyMap<string, string>,
): readonly RuntimeService[] {
	return declaration.services.map(service => {
		const { name, port, healthPath, route } = service
		const image = images.get(name)
		if (!image) throw new Error(`No image was staged for ${name}`)
		const secrets = [
			...service.secrets.map(key => [key, external[key]] as const),
			...service.generatedSecrets.map(
				key => [key, app.generatedSecrets[key]] as const,
			),
		]
		const values = secrets.map(([key, value]) => {
			if (typeof value !== 'string' || value.includes('\0'))
				throw new Error(`No usable secret value for ${key} on ${name}`)
			return [key, value] as const
		})
		return {
			name,
			port,
			image,
			healthPath,
			environment: {
				...declaration.variables,
				...(service.needsR2 && app.objectStorage),
				...Object.fromEntries(values),
			},
			route: route
				? { ...route, certificate: app.certificates[route.hostname] }
				: undefined,
		}
	})
}

type HetznerContext = ReleaseContext & {
	readonly appVault: RawAppVault
	readonly token: string
	readonly refuseStaleRelease: () => Promise<void>
}

async function openDestination(
	context: HetznerContext,
	assignment: VpsAssignment,
	configuration: Pick<AppProvision, 'backend'> & {
		readonly credentials: Awaited<ReturnType<typeof hetznerCredentials>>
	},
): Promise<{
	readonly vps: Awaited<ReturnType<typeof provisionVps>>
	readonly destination: Awaited<ReturnType<typeof connectVps>>
}> {
	const hostProgram = readFileSync(join(context.root, VPS_PROGRAM), 'utf8')
	const vps = await inGroup('Provision the assigned VPS', () =>
		provisionVps({
			...configuration,
			project: 'nextnode-hetzner-vps',
			stack: assignment.id,
			assignment,
			workDirectory: scratchDirectory('pulumi-vps'),
			hostProgram,
		}),
	)
	const destination = await inGroup(
		'Verify the assigned VPS over Tailscale SSH',
		() => connectVps(vps, context.root, hostProgram),
	)
	return { vps, destination }
}

function appResources(
	subject: HetznerSubject,
	repositoryId: string,
	provision: Pick<
		AppProvision,
		| 'backend'
		| 'credentials'
		| 'ip'
		| 'owner'
		| 'routes'
		| 'publicBuckets'
		| 'retained'
		| 'existingRoutes'
	>,
): Promise<ProvisionedApp> {
	const { services } = subject.declaration
	return inGroup('Provision DNS, TLS and application resources', () =>
		provisionApp({
			...provision,
			project: `nextnode-hetzner-${repositoryId}`,
			stack: subject.deployable.name,
			workDirectory: scratchDirectory('pulumi-app'),
			buckets: subject.resources.buckets,
			bucketAccess: services.some(service => service.needsR2),
			generatedSecrets: [
				...new Set(
					services.flatMap(service => service.generatedSecrets),
				),
			],
		}),
	)
}

async function prepareHetzner(
	subject: HetznerSubject,
	context: HetznerContext,
): Promise<Prepared> {
	const { root, event, artifact, identity, vault, appVault } = context
	const { declaration, deployable } = subject
	const assignment = assignedTarget(
		root,
		event.repositoryId,
		subject.deployable,
		declaration,
	)
	refuseUnexpectedImages(artifact, declaration)
	const credentials = await hetznerCredentials(identity, vault)
	const claims = await claimHetznerResources(
		accountOf(credentials),
		subject,
		event.repositoryId,
		assignment,
	)
	const external = await appSecrets(
		identity,
		vault,
		appVault,
		declaration.services.flatMap(service => service.secrets),
	)
	const server = await openDestination(context, assignment, {
		backend: claims.backend,
		credentials,
	})
	const project = `app-${event.repositoryId}-${deployable.name}`
	const { images, facts } = await prepareImages(
		{ ...context, destination: server.destination, project },
		subject,
	)
	const app = await appResources(subject, event.repositoryId, {
		...claims,
		credentials,
		ip: server.vps.ip,
	})
	return {
		...server,
		project,
		facts,
		routes: claims.routes,
		services: runtimeServices(declaration, app, external, images),
		finishStorage: app.finishStorage,
	}
}

type Prepared = Awaited<ReturnType<typeof openDestination>> & {
	readonly project: string
	readonly facts: readonly Fact[]
	readonly routes: AppProvision['routes']
	readonly services: readonly RuntimeService[]
	readonly finishStorage: ProvisionedApp['finishStorage']
}

export async function releaseHetzner(
	subject: HetznerSubject,
	context: HetznerContext,
): Promise<Released> {
	const prepared = await prepareHetzner(subject, context)
	const { destination, project, services } = prepared
	await context.refuseStaleRelease()
	const deployed = await inGroup(
		'Deploy and check all service health endpoints',
		() =>
			deployToVps(destination, {
				project,
				revision: context.event.headSha,
				services,
			}),
	)
	if (prepared.finishStorage)
		await inGroup(
			'Revoke superseded R2 credentials',
			prepared.finishStorage,
		).catch((error: unknown) => {
			throw new Error(
				`Commit ${short(context.event.headSha)} is serving at https://${subject.declaration.hostname}. Superseded R2 credentials could not be revoked. Retry Release to complete revocation. ${causeOf(error)}`,
				{ cause: error },
			)
		})
	return describeRelease(subject, context.event.headSha, prepared, deployed)
}

function describeRelease(
	subject: HetznerSubject,
	revision: string,
	{ vps, facts, routes }: Prepared,
	deployed: Awaited<ReturnType<typeof deployToVps>>,
): Released {
	const {
		deployable: { name },
		declaration: { hostname },
	} = subject
	const url = `https://${hostname}`
	return {
		name,
		url,
		facts: [
			['Address', url],
			['Commit', `\`${short(revision)}\``],
			['VPS', `\`${vps.hostname}\` (Hetzner server ${vps.id})`],
			['Health', `HTTP ${deployed.status}`],
			[
				'Previous revision',
				deployed.previous
					? `\`${short(deployed.previous)}\``
					: 'First deployment',
			],
			...routes.map((route): Fact => [
				route.hostname,
				route.mode === 'proxied'
					? 'Cloudflare proxy, Full (strict)'
					: 'DNS-only, Caddy ACME',
			]),
			...facts,
		],
	}
}
