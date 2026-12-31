import { readFileSync } from 'node:fs'
import { join } from 'node:path'

import { scratchDirectory } from '../adapters/artifact-files.ts'
import { accountOf } from '../adapters/cloudflare-api.ts'
import { inGroup } from '../adapters/github.ts'
import { connectVps, deployToVps } from '../adapters/hetzner-ssh.ts'
import { provisionVps } from '../adapters/hetzner.ts'
import { provisionApp } from '../adapters/pulumi-hetzner-app.ts'
import { short } from '../domain/deploy-selection.ts'
import { VPS_PROGRAM } from '../domain/hetzner-platform.ts'
import { causeOf } from '../domain/refusal.ts'

import {
	assignedTarget,
	committedAssignments,
	refuseUnexpectedImages,
} from './hetzner-job.ts'
import { claimHetznerResources } from './release-hetzner-claims.ts'
import { prepareImages } from './release-hetzner-images.ts'
import { hetznerRuntime } from './release-hetzner-runtime.ts'

import type {
	AppProvision,
	ProvisionedApp,
} from '../adapters/pulumi-hetzner-app.ts'
import type { Fact, Released } from '../domain/deploy-summary.ts'
import type { VpsAssignment } from '../domain/hetzner-assignment.ts'
import type { HetznerCredentials } from '../domain/platform.ts'
import type { HetznerSubject } from '../domain/subject.ts'
import type { ReleaseContext } from './deploy-job.ts'
import type { Claims } from './release-hetzner-claims.ts'

export type HetznerContext = ReleaseContext & {
	readonly token: string
	readonly refuseStaleRelease: () => Promise<void>
}

async function openDestination(
	context: HetznerContext,
	assignment: VpsAssignment,
	configuration: Pick<AppProvision, 'backend'> & {
		readonly credentials: HetznerCredentials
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
	const { services, postgres } = subject.declaration
	return inGroup('Provision DNS, TLS and application resources', () =>
		provisionApp({
			...provision,
			project: `nextnode-hetzner-${repositoryId}`,
			stack: subject.deployable.name,
			workDirectory: scratchDirectory('pulumi-app'),
			buckets: subject.resources.buckets,
			bucketAccess: services.some(service => service.needsR2),
			postgres: Boolean(postgres),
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
	const { root, event, artifact } = context
	const { declaration, deployable } = subject
	const assignment = assignedTarget(
		await committedAssignments(root, context.api, event),
		event,
		subject.deployable,
		declaration,
	)
	refuseUnexpectedImages(artifact, declaration)
	const credentials = await context.credentials.hetzner()
	const external = await context.credentials.application(
		declaration.services.flatMap(service => service.secrets),
		deployable.environment,
	)
	const claims = await claimHetznerResources(
		accountOf(credentials),
		subject,
		event.repositoryId,
		assignment,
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
		runtime: hetznerRuntime(declaration, app, external, images),
		finishStorage: app.finishStorage,
		finishWww: claims.finishWww,
	}
}

type Prepared = Awaited<ReturnType<typeof openDestination>> & {
	readonly project: string
	readonly facts: readonly Fact[]
	readonly routes: AppProvision['routes']
	readonly runtime: ReturnType<typeof hetznerRuntime>
	readonly finishStorage: ProvisionedApp['finishStorage']
	readonly finishWww: Claims['finishWww']
}

export async function releaseHetzner(
	subject: HetznerSubject,
	context: HetznerContext,
): Promise<Released> {
	const prepared = await prepareHetzner(subject, context)
	const { destination, project, runtime } = prepared
	await context.refuseStaleRelease()
	const deployed = await inGroup(
		'Deploy and check all service health endpoints',
		() =>
			deployToVps(destination, {
				project,
				revision: context.event.headSha,
				...runtime,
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
	const redirect = await prepared.finishWww(context.declaredHostnames)
	const { headSha } = context.event
	const released = describeRelease(subject, headSha, prepared, deployed)
	return { ...released, facts: [...released.facts, ...redirect] }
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
			['Slot', `\`${deployed.slot}\``],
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
