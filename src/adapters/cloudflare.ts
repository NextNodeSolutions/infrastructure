import { createHash } from 'node:crypto'

import { STATE_BUCKET } from '../domain/platform.ts'
import { FULL_TRAFFIC_PERCENT } from '../domain/release-policy.ts'

import { ask, decode, refused, resultOf, resultsOf } from './cloudflare-api.ts'
import { hasBucket } from './cloudflare-stores.ts'
import { maskSecret } from './github.ts'
import {
	fieldsOf,
	isSuccess,
	NOT_FOUND,
	refusalFieldsOf,
	UNAUTHORIZED,
} from './http.ts'

import type { Fields } from '../domain/decode.ts'
import type { Zone } from '../domain/hostname.ts'
import type {
	ServingRevision,
	TrafficDistribution,
	TrafficSlice,
} from '../domain/release-policy.ts'
import type { Account } from './cloudflare-api.ts'
import type { Reply } from './http.ts'

const ZONES_PER_PAGE = 50
const PERCENTAGE_STRATEGY = 'percentage'
const DEPLOYMENT_STRATEGIES = [PERCENTAGE_STRATEGY] as const
const WORKER_NOT_FOUND_CODE = 10007

export type StateKeys = {
	readonly accessKeyId: string
	readonly secretAccessKey: string
	readonly region: string
}

export type StateBackend = {
	readonly objectEndpoint: string
	readonly url: string
	readonly keys: StateKeys
}

const STATE_REGION = 'auto'

// The Worker a hostname is attached to as a custom domain, when one is.
export async function hostnameHolder(
	account: Account,
	hostname: string,
): Promise<string | undefined> {
	const [attached] = resultsOf(
		await ask(
			account,
			'GET',
			`/accounts/${account.id}/workers/domains?hostname=${encodeURIComponent(hostname)}`,
		),
		`look up the Worker of ${hostname}`,
	)
	if (!attached) return undefined
	return decode.string(attached, 'service')
}

function settingsOf(account: Account, worker: string): string {
	return `/accounts/${account.id}/workers/scripts/${worker}/script-settings`
}

// The tags of a Worker, and none when the account holds no Worker of that name.
export async function workerTags(
	account: Account,
	worker: string,
): Promise<readonly string[] | undefined> {
	const reply = await ask(account, 'GET', settingsOf(account, worker))
	if (reply.status === NOT_FOUND) return undefined
	const settings = resultOf(
		reply,
		`read the tags of ${worker}`,
		'the settings',
	)
	return Array.isArray(settings.tags) ? decode.strings(settings, 'tags') : []
}

export async function tagWorker(
	account: Account,
	worker: string,
	tags: readonly string[],
): Promise<void> {
	const reply = await ask(account, 'PATCH', settingsOf(account, worker), {
		tags,
	})
	if (!isSuccess(reply)) throw refused(reply, `tag ${worker}`)
}

function deploymentsOf(account: Account, worker: string): string {
	return `/accounts/${account.id}/workers/scripts/${encodeURIComponent(worker)}/deployments`
}

function decodeSlice(entry: Fields): TrafficSlice {
	const version = decode.string(entry, 'version_id')
	const percentage = decode.number(entry, 'percentage')
	if (
		!Number.isFinite(percentage) ||
		percentage <= 0 ||
		percentage > FULL_TRAFFIC_PERCENT
	) {
		throw new Error(
			`Cloudflare: deployment percentage for ${version} must be between 0 and ${FULL_TRAFFIC_PERCENT}`,
		)
	}
	return { version, percentage }
}

function decodeDeployment(fields: Fields): ServingRevision {
	decode.oneOf(fields, 'strategy', DEPLOYMENT_STRATEGIES)
	const [first, ...rest] = decode.records(fields, 'versions').map(decodeSlice)
	if (!first) {
		throw new Error('Cloudflare: deployment versions must not be empty')
	}
	const distribution: TrafficDistribution = [first, ...rest]
	return { id: decode.string(fields, 'id'), distribution }
}

function isWorkerNotFound(reply: Reply): boolean {
	if (reply.status !== NOT_FOUND) return false
	const errors = refusalFieldsOf(reply)?.errors
	if (!Array.isArray(errors)) return false
	return decode
		.records({ errors }, 'errors')
		.some(error => error.code === WORKER_NOT_FOUND_CODE)
}

// The first entry of Cloudflare's deployment list is the active serving deployment.
// HTTP 404 with Cloudflare code 10007 means the Worker does not exist yet.
export async function currentWorkerDeployment(
	account: Account,
	worker: string,
): Promise<ServingRevision | undefined> {
	const reply = await ask(account, 'GET', deploymentsOf(account, worker))
	if (isWorkerNotFound(reply)) return undefined
	const payload = resultOf(
		reply,
		`read the deployments of ${worker}`,
		'the deployments',
	)
	const [active] = decode.records(payload, 'deployments')
	if (!active) return undefined
	return decodeDeployment(active)
}

export type WorkerRestore = {
	readonly target: ServingRevision
	readonly message: string
	readonly isForced: boolean
}

// Restores the exact captured version(s) and split. Cloudflare refuses, with code 10220,
// to restore a version whose secrets changed since, unless the restore is forced.
// Returns the created deployment ID; the caller reads back the active deployment via
// GET to verify both the ID and full traffic distribution.
export async function restoreWorkerDeployment(
	account: Account,
	worker: string,
	{ target, message, isForced }: WorkerRestore,
): Promise<string> {
	const path = `${deploymentsOf(account, worker)}${isForced ? '?force=true' : ''}`
	const reply = await ask(account, 'POST', path, {
		strategy: PERCENTAGE_STRATEGY,
		versions: target.distribution.map(({ version, percentage }) => ({
			version_id: version,
			percentage,
		})),
		annotations: {
			'workers/message': message,
		},
	})
	const created = resultOf(
		reply,
		`restore the deployment of ${worker}`,
		'the deployment',
	)
	return decode.string(created, 'id')
}

function pageCountOf(reply: Reply): number {
	const paging = decode.record(
		fieldsOf(reply, 'Cloudflare').result_info,
		'result_info',
	)
	return decode.number(paging, 'total_pages')
}

async function zonesFrom(
	account: Account,
	page: number,
): Promise<readonly Fields[]> {
	const reply = await ask(
		account,
		'GET',
		`/zones?account.id=${account.id}&per_page=${ZONES_PER_PAGE}&page=${page}`,
	)
	const zones = resultsOf(reply, 'list the zones of the account')
	if (page >= pageCountOf(reply)) return zones
	return [...zones, ...(await zonesFrom(account, page + 1))]
}

export async function listZones(account: Account): Promise<readonly Zone[]> {
	const zones = await zonesFrom(account, 1)
	return zones.map(zone => ({
		id: decode.string(zone, 'id'),
		name: decode.string(zone, 'name'),
	}))
}

export async function recordTypesAt(
	account: Account,
	zone: Zone,
	hostname: string,
): Promise<readonly string[]> {
	const records = resultsOf(
		await ask(
			account,
			'GET',
			`/zones/${zone.id}/dns_records?name=${encodeURIComponent(hostname)}`,
		),
		`read the DNS records of ${hostname}`,
	)
	return records.map(record => decode.string(record, 'type'))
}

// Two releases of a first run may both find the bucket missing: the one that loses the
// creation finds it made.
async function ensureStateBucket(account: Account): Promise<void> {
	if (await hasBucket(account, STATE_BUCKET)) return
	const created = await ask(
		account,
		'POST',
		`/accounts/${account.id}/r2/buckets`,
		{ name: STATE_BUCKET },
	)
	if (isSuccess(created) || (await hasBucket(account, STATE_BUCKET))) return
	throw refused(created, `create the bucket ${STATE_BUCKET}`)
}

// User tokens verify at /user/tokens/verify; account-owned tokens return 401 there and
// verify under /accounts/<id>/tokens/verify instead.
async function verifyToken(account: Account): Promise<Fields> {
	const userReply = await ask(account, 'GET', '/user/tokens/verify')
	if (isSuccess(userReply)) {
		return resultOf(userReply, 'verify its own token', 'the token')
	}
	if (userReply.status !== UNAUTHORIZED) {
		throw refused(userReply, 'verify its own token')
	}
	return resultOf(
		await ask(account, 'GET', `/accounts/${account.id}/tokens/verify`),
		'verify its own token',
		'the token',
	)
}

// The state lives in an R2 bucket behind Pulumi's S3 backend. R2's S3 API takes the API
// token itself as a key pair: its id as the access key, its SHA-256 as the secret key.
export async function stateBackend(account: Account): Promise<StateBackend> {
	await ensureStateBucket(account)
	const token = await verifyToken(account)
	const secretKey = createHash('sha256').update(account.token).digest('hex')
	maskSecret(secretKey)
	const endpoint = `${account.id}.r2.cloudflarestorage.com`
	return {
		objectEndpoint: `https://${endpoint}/${STATE_BUCKET}/`,
		url: `s3://${STATE_BUCKET}?endpoint=${endpoint}&region=${STATE_REGION}&s3ForcePathStyle=true`,
		keys: {
			accessKeyId: decode.string(token, 'id'),
			secretAccessKey: secretKey,
			region: STATE_REGION,
		},
	}
}
