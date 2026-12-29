import { decoder } from '../domain/decode.ts'

import {
	fieldsOf,
	isSuccess,
	NOT_FOUND,
	refusalFieldsOf,
	send,
} from './http.ts'

import type { Fields } from '../domain/decode.ts'
import type { CloudflareCredentials } from '../domain/platform.ts'
import type { Reply, Request } from './http.ts'

const API = 'https://api.cloudflare.com/client/v4'

export type Account = {
	readonly id: string
	readonly token: string
}

export const decode = decoder(message => new Error(`Cloudflare: ${message}`))

export function accountOf(credentials: CloudflareCredentials): Account {
	return {
		id: credentials.cloudflareAccount,
		token: credentials.cloudflareToken,
	}
}

export function ask(
	account: Account,
	method: string,
	path: string,
	body?: Request['body'],
): Promise<Reply> {
	return send({
		method,
		url: `${API}${path}`,
		headers: { authorization: `Bearer ${account.token}` },
		body,
	})
}

function reasonsOf(reply: Reply): string {
	const errors = refusalFieldsOf(reply)?.errors
	if (!Array.isArray(errors)) return ''
	return decode
		.records({ errors }, 'errors')
		.map(error => String(error.message))
		.join('; ')
}

export function refused(reply: Reply, action: string): Error {
	return new Error(
		`Cloudflare refused to ${action} (HTTP ${reply.status}): ${reasonsOf(reply)}`,
	)
}

export function resultOf(reply: Reply, action: string, what: string): Fields {
	if (!isSuccess(reply)) throw refused(reply, action)
	return decode.record(fieldsOf(reply, 'Cloudflare').result, what)
}

export function workerScriptPath(account: Account, worker: string): string {
	return `/accounts/${account.id}/workers/scripts/${encodeURIComponent(worker)}`
}

const WORKER_NOT_FOUND_CODE = 10007

export function isWorkerNotFound(reply: Reply): boolean {
	if (reply.status !== NOT_FOUND) return false
	const errors = refusalFieldsOf(reply)?.errors
	if (!Array.isArray(errors)) return false
	return decode
		.records({ errors }, 'errors')
		.some(error => error.code === WORKER_NOT_FOUND_CODE)
}

export async function workerVersionMessage(
	account: Account,
	worker: string,
	version: string,
): Promise<string | undefined> {
	const payload = resultOf(
		await ask(
			account,
			'GET',
			`${workerScriptPath(account, worker)}/versions/${encodeURIComponent(version)}`,
		),
		`read version ${version} of ${worker}`,
		'the Worker version',
	)
	const annotations = decode.optionalRecord(payload, 'annotations')
	return annotations && decode.optionalString(annotations, 'workers/message')
}

export function resultsOf(reply: Reply, action: string): readonly Fields[] {
	if (!isSuccess(reply)) throw refused(reply, action)
	return decode.records(fieldsOf(reply, 'Cloudflare'), 'result')
}
