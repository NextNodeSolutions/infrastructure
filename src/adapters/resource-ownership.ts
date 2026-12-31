import { decoder } from '../domain/decode.ts'
import { refusal } from '../domain/refusal.ts'

import { encodePath, fieldsOf, isSuccess, NOT_FOUND, send } from './http.ts'

import type { Fields } from '../domain/decode.ts'
import type { Ownership } from '../domain/ownership.ts'
import type { StateBackend } from './cloudflare.ts'
import type { Reply } from './http.ts'

const PRECONDITION_FAILED = 412
const decode = decoder(message => new Error(`Resource ownership: ${message}`))

async function request(
	backend: StateBackend,
	method: 'GET' | 'PUT',
	key: string,
	record?: Fields,
): Promise<Reply> {
	const { AwsClient } = await import('aws4fetch')
	const signer = new AwsClient({ ...backend.keys, service: 's3' })
	const url = new URL(`ownership/${encodePath(key)}`, backend.objectEndpoint)
	const headers = new Headers({ 'content-type': 'application/json' })
	if (record) headers.set('if-none-match', '*')
	const signed = await signer.sign(url, {
		method,
		headers,
		body: record ? JSON.stringify(record) : null,
	})
	return send({
		method,
		url: signed.url,
		headers: Object.fromEntries(signed.headers),
		body: record,
	})
}

type Reserving = {
	readonly backend: StateBackend
	readonly owner: string
	readonly file: string
}

async function reserveName(
	{ backend, owner, file }: Reserving,
	key: string,
): Promise<void> {
	const written = await request(backend, 'PUT', key, { owner })
	if (isSuccess(written)) return
	if (written.status !== PRECONDITION_FAILED) {
		throw new Error(
			`The ownership store refused to reserve ${key} (HTTP ${written.status})`,
		)
	}
	const holder = await claimHolder(backend, key)
	if (!holder) throw new Error(`The ownership claim for ${key} disappeared`)
	if (holder === owner) return
	throw refusal(
		file,
		`${key} is reserved by ${holder}, not ${owner}. Choose another name; no existing claim is replaced`,
	)
}

async function claimRecord(
	backend: StateBackend,
	key: string,
): Promise<Reply | undefined> {
	const reply = await request(backend, 'GET', key)
	if (reply.status === NOT_FOUND) return undefined
	if (isSuccess(reply)) return reply
	throw new Error(
		`The ownership store refused to read ${key} (HTTP ${reply.status})`,
	)
}

export async function claimHolder(
	backend: StateBackend,
	key: string,
): Promise<string | undefined> {
	const record = await claimRecord(backend, key)
	return (
		record && decode.string(fieldsOf(record, 'ownership record'), 'owner')
	)
}

// A claim is the record itself: one that exists is held, whatever it names as its owner.
export async function isClaimed(
	backend: StateBackend,
	key: string,
): Promise<boolean> {
	return Boolean(await claimRecord(backend, key))
}

export async function reserveOwnership(
	backend: StateBackend,
	ownership: Ownership,
	file: string,
): Promise<void> {
	const reserving = { backend, owner: ownership.owner, file }
	await Promise.all(ownership.keys.map(key => reserveName(reserving, key)))
}
