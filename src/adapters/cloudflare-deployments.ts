import { FULL_TRAFFIC_PERCENT } from '../domain/release-policy.ts'

import {
	ask,
	decode,
	isWorkerNotFound,
	resultOf,
	workerScriptPath,
} from './cloudflare-api.ts'

import type { Fields } from '../domain/decode.ts'
import type {
	ServingRevision,
	TrafficDistribution,
	TrafficSlice,
} from '../domain/release-policy.ts'
import type { Account } from './cloudflare-api.ts'

const PERCENTAGE_STRATEGY = 'percentage'
const DEPLOYMENT_STRATEGIES = [PERCENTAGE_STRATEGY] as const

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

// The first entry of Cloudflare's deployment list is the active serving deployment.
export async function currentWorkerDeployment(
	account: Account,
	worker: string,
): Promise<ServingRevision | undefined> {
	const reply = await ask(
		account,
		'GET',
		`${workerScriptPath(account, worker)}/deployments`,
	)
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

type WorkerRestore = {
	readonly target: ServingRevision
	readonly message: string
	readonly isForced: boolean
}

// Cloudflare refuses, with code 10220, to restore a version whose secrets changed unless forced.
export async function restoreWorkerDeployment(
	account: Account,
	worker: string,
	{ target, message, isForced }: WorkerRestore,
): Promise<string> {
	const path = `${workerScriptPath(account, worker)}/deployments${isForced ? '?force=true' : ''}`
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
