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

function errorsOf(reply: Reply): readonly Fields[] {
	const errors = refusalFieldsOf(reply)?.errors
	return Array.isArray(errors) ? decode.recordList(errors, 'errors') : []
}

function reasonsOf(reply: Reply): string {
	return errorsOf(reply)
		.map(error =>
			typeof error.code === 'number'
				? `[${error.code}] ${String(error.message)}`
				: String(error.message),
		)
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
	return (
		reply.status === NOT_FOUND &&
		errorsOf(reply).some(error => error.code === WORKER_NOT_FOUND_CODE)
	)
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
