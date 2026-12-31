import { retainedStores } from '../adapters/cloudflare-stores.ts'
import {
	hostnameHolder,
	listZones,
	recordTypesAt,
	stateBackend,
	workerTags,
} from '../adapters/cloudflare.ts'
import { isClaimed, reserveOwnership } from '../adapters/resource-ownership.ts'
import { declarationFile } from '../domain/deployable.ts'
import { refuseTakenHostname, zoneFor } from '../domain/hostname.ts'
import {
	bucketClaimKey,
	databaseClaimKey,
	ownershipOf,
	refuseWorkerNotHandedOver,
	withOwner,
	workerClaimKey,
} from '../domain/ownership.ts'
import { refusal } from '../domain/refusal.ts'

import { releaseWww } from './release-www.ts'

import type { Account } from '../adapters/cloudflare-api.ts'
import type { StateBackend } from '../adapters/cloudflare.ts'
import type { WorkerDeclaration } from '../domain/declaration.ts'
import type { Deployable } from '../domain/deployable.ts'
import type { ResourcePlan, RetainedStores } from '../domain/resources.ts'

export type Claim = {
	readonly repository: string
	readonly repositoryId: string
	readonly deployable: Deployable
	readonly declaration: WorkerDeclaration
	readonly plan: ResourcePlan
}

async function refuseTakeover(
	backend: StateBackend,
	{ repository, deployable }: Claim,
	tags: readonly string[] | undefined,
): Promise<void> {
	if (!tags || (await isClaimed(backend, workerClaimKey(deployable.name)))) {
		return
	}
	refuseWorkerNotHandedOver(
		{ worker: deployable.name, repository, tags },
		declarationFile(deployable.directory),
	)
}

async function checkedExternalStores(
	account: Account,
	backend: StateBackend,
	{ deployable, plan }: Claim,
	tags: readonly string[] | undefined,
): Promise<RetainedStores> {
	const retained = await retainedStores(account, plan)
	const existing = [
		...(tags ? [workerClaimKey(deployable.name)] : []),
		...retained.databases.map(database => databaseClaimKey(database.name)),
		...retained.buckets.map(bucket => bucketClaimKey(bucket.name)),
	]
	await Promise.all(
		existing.map(async key => {
			if (await isClaimed(backend, key)) return
			throw refusal(
				declarationFile(deployable.directory),
				`${key} already exists without a platform ownership claim. Choose an unused name`,
			)
		}),
	)
	return retained
}

async function refuseTaken(
	account: Account,
	{ deployable, declaration }: Claim,
): Promise<boolean> {
	const hostname = declaration.domain
	if (!hostname) return false
	const worker = deployable.name
	const holder = await hostnameHolder(account, hostname)
	if (holder === worker) return false
	const zone = zoneFor(hostname, await listZones(account))
	const recordTypes =
		zone && !holder ? await recordTypesAt(account, zone, hostname) : []
	refuseTakenHostname(
		{ hostname, worker, holder, zone, recordTypes },
		declarationFile(deployable.directory),
	)
	return true
}

export type ClaimedWorker = {
	readonly tags: readonly string[]
	readonly backend: StateBackend
	readonly finishWww: (
		declaredHostnames: ReadonlySet<string>,
	) => ReturnType<typeof releaseWww>
	readonly isFirstHostnameAttachment: boolean
	readonly retained: RetainedStores | undefined
}

export async function claimWorker(
	account: Account,
	claim: Claim,
	externalOwner?: string,
): Promise<ClaimedWorker> {
	const { repository, deployable, declaration, plan } = claim
	const tags = await workerTags(account, deployable.name)
	const isFirstHostnameAttachment = await refuseTaken(account, claim)
	const backend = await stateBackend(account)
	// Checked before the reservation, so that a refused release leaves no claim behind.
	const retained = externalOwner
		? await checkedExternalStores(account, backend, claim, tags)
		: undefined
	if (!externalOwner) await refuseTakeover(backend, claim, tags)
	const file = declarationFile(deployable.directory)
	const ownership = ownershipOf({
		repositoryId: claim.repositoryId,
		worker: deployable.name,
		hostname: declaration.domain,
		plan,
	})
	await reserveOwnership(backend, ownership, file)
	return {
		tags: withOwner(
			tags ?? [],
			externalOwner ? `${externalOwner}/${repository}` : repository,
		),
		backend,
		finishWww: declaredHostnames =>
			releaseWww({
				account,
				backend,
				owner: ownership.owner,
				file,
				declaredHostnames,
				domain: declaration.domain,
				enabled: declaration.www,
			}),
		isFirstHostnameAttachment,
		retained,
	}
}
