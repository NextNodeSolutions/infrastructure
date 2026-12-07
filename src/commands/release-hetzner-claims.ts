import {
	refuseExistingPublicBucket,
	refuseExistingRoute,
} from '../adapters/cloudflare-hetzner.ts'
import { hasBucket } from '../adapters/cloudflare-stores.ts'
import { listZones, stateBackend } from '../adapters/cloudflare.ts'
import { isClaimed, reserveOwnership } from '../adapters/resource-ownership.ts'
import { declarationFile } from '../domain/deployable.ts'
import { hetznerRoute } from '../domain/hetzner-release.ts'
import { zoneFor } from '../domain/hostname.ts'
import { refusal } from '../domain/refusal.ts'

import type { Account } from '../adapters/cloudflare-api.ts'
import type { StateBackend } from '../adapters/cloudflare.ts'
import type { HetznerDeclaration } from '../domain/declaration.ts'
import type { VpsAssignment } from '../domain/hetzner-assignment.ts'
import type { HetznerRoute, PublicBucket } from '../domain/hetzner-release.ts'
import type { Zone } from '../domain/hostname.ts'
import type { Subject } from '../domain/subject.ts'

type Network = {
	readonly routes: readonly HetznerRoute[]
	readonly publicBuckets: readonly PublicBucket[]
}

type Claims = Network & {
	readonly owner: string
	readonly backend: StateBackend
}

async function networkOf(
	account: Account,
	subject: Subject,
	declaration: HetznerDeclaration,
): Promise<Network> {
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
	subject: Subject & { readonly declaration: HetznerDeclaration },
	repositoryId: string,
	assignment: VpsAssignment,
): Promise<Claims> {
	const { name, directory } = subject.deployable
	const file = declarationFile(directory)
	const owner = `${repositoryId}/${name}`
	const network = await networkOf(account, subject, subject.declaration)
	await Promise.all([
		...network.routes.map(route =>
			refuseExistingRoute(account, route, owner),
		),
		...network.publicBuckets.map(bucket =>
			refuseExistingPublicBucket(account, bucket),
		),
	])
	const backend = await stateBackend(account)
	const buckets = await availableBuckets(account, backend, subject)
	await reserveOwnership(
		backend,
		{ owner: assignment.id, keys: [`hetzner/placement/${owner}`] },
		file,
	)
	await reserveOwnership(
		backend,
		{
			owner,
			keys: [
				`hetzner/applications/${name}`,
				...[...network.routes, ...network.publicBuckets].map(
					route => `hostnames/${route.hostname}`,
				),
				...buckets,
			],
		},
		file,
	)
	return { ...network, owner, backend }
}

async function availableBuckets(
	account: Account,
	backend: StateBackend,
	subject: Subject,
): Promise<readonly string[]> {
	const file = declarationFile(subject.deployable.directory)
	return Promise.all(
		subject.resources.buckets.map(async bucket => {
			const key = `r2/${bucket.name}`
			if (
				(await hasBucket(account, bucket.name)) &&
				!(await isClaimed(backend, key))
			)
				throw refusal(
					file,
					`R2 bucket ${bucket.name} exists outside the platform's ownership claims`,
				)
			return key
		}),
	)
}
