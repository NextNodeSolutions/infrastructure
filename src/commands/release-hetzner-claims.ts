import {
	existingPublicBucket,
	existingRoute,
} from '../adapters/cloudflare-hetzner.ts'
import { hasBucket } from '../adapters/cloudflare-stores.ts'
import { listZones, stateBackend } from '../adapters/cloudflare.ts'
import { isClaimed, reserveOwnership } from '../adapters/resource-ownership.ts'
import { declarationFile } from '../domain/deployable.ts'
import { hetznerRoute } from '../domain/hetzner-release.ts'
import { zoneFor } from '../domain/hostname.ts'
import {
	bucketClaimKey,
	hetznerOwnershipOf,
	hostnameClaimKey,
} from '../domain/ownership.ts'
import { refusal } from '../domain/refusal.ts'

import { releaseWww } from './release-www.ts'

import type { Account } from '../adapters/cloudflare-api.ts'
import type { StateBackend } from '../adapters/cloudflare.ts'
import type { VpsAssignment } from '../domain/hetzner-assignment.ts'
import type { HetznerRoute, PublicBucket } from '../domain/hetzner-release.ts'
import type { Zone } from '../domain/hostname.ts'
import type { RetainedStores } from '../domain/resources.ts'
import type { HetznerSubject, Subject } from '../domain/subject.ts'

export type Claims = {
	readonly routes: readonly HetznerRoute[]
	readonly publicBuckets: readonly PublicBucket[]
	readonly owner: string
	readonly backend: StateBackend
	readonly retained: RetainedStores
	readonly existingRoutes: ReadonlyMap<string, string>
	readonly finishWww: (
		declaredHostnames: ReadonlySet<string>,
	) => ReturnType<typeof releaseWww>
}

type Network = Pick<Claims, 'routes' | 'publicBuckets'>

async function networkOf(
	account: Account,
	subject: HetznerSubject,
): Promise<Network> {
	const { declaration } = subject
	const zones = await listZones(account)
	const zoneOf = (hostname: string): Zone => {
		const zone = zoneFor(hostname, zones)
		if (zone) return zone
		throw refusal(
			declarationFile(subject.deployable.directory),
			`no Cloudflare zone serves ${hostname}`,
		)
	}
	const routes = declaration.services.flatMap(({ route }) =>
		route ? [hetznerRoute(route.hostname, zoneOf(route.hostname))] : [],
	)
	const publicBuckets = declaration.buckets.flatMap(
		({ binding, hostname }) => {
			if (!hostname) return []
			const bucket = subject.resources.buckets.find(
				resource => resource.binding === binding,
			)
			if (!bucket)
				throw new Error(`No R2 bucket name was derived for ${binding}`)
			return [{ name: bucket.name, hostname, zone: zoneOf(hostname) }]
		},
	)
	return { routes, publicBuckets }
}

export async function claimHetznerResources(
	account: Account,
	subject: HetznerSubject,
	repositoryId: string,
	assignment: VpsAssignment,
): Promise<Claims> {
	const { name, directory } = subject.deployable
	const file = declarationFile(directory)
	const network = await networkOf(account, subject)
	const { placement, application } = hetznerOwnershipOf({
		repositoryId,
		application: name,
		vps: assignment.id,
		hostnames: [...network.routes, ...network.publicBuckets].map(
			route => route.hostname,
		),
		plan: subject.resources,
	})
	const { owner } = application
	const backend = await stateBackend(account)
	const [existingRoutes, retained] = await Promise.all([
		claimedRoutes(account, backend, network.routes, owner),
		claimedBuckets(account, backend, subject),
		Promise.all(
			network.publicBuckets.map(async bucket => {
				if (await existingPublicBucket(account, bucket))
					await requireHostnameClaim(backend, bucket.hostname)
			}),
		),
	])
	await reserveOwnership(backend, placement, file)
	await reserveOwnership(backend, application, file)
	return {
		...network,
		owner,
		backend,
		existingRoutes,
		retained,
		finishWww: declaredHostnames =>
			releaseWww({
				account,
				backend,
				owner,
				file,
				declaredHostnames,
				domain: subject.declaration.hostname,
				enabled: subject.declaration.www,
			}),
	}
}

async function claimedRoutes(
	account: Account,
	backend: StateBackend,
	routes: readonly HetznerRoute[],
	owner: string,
): Promise<ReadonlyMap<string, string>> {
	const records = await Promise.all(
		routes.map(async route => {
			const { hostname } = route
			const id = await existingRoute(account, route, owner)
			if (!id) return []
			await requireHostnameClaim(backend, hostname)
			return [[hostname, id] as const]
		}),
	)
	return new Map(records.flat())
}

async function requireHostnameClaim(
	backend: StateBackend,
	hostname: string,
): Promise<void> {
	if (!(await isClaimed(backend, hostnameClaimKey(hostname))))
		throw new Error(
			`${hostname} has a DNS record outside the platform's ownership claims`,
		)
}

async function claimedBuckets(
	account: Account,
	backend: StateBackend,
	subject: Subject,
): Promise<RetainedStores> {
	const file = declarationFile(subject.deployable.directory)
	const buckets = await Promise.all(
		subject.resources.buckets.map(async bucket => {
			if (!(await hasBucket(account, bucket.name))) return []
			if (!(await isClaimed(backend, bucketClaimKey(bucket.name))))
				throw refusal(
					file,
					`R2 bucket ${bucket.name} exists outside the platform's ownership claims`,
				)
			return [bucket]
		}),
	)
	return { databases: [], buckets: buckets.flat() }
}
