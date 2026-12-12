import { decoder } from '../domain/decode.ts'

import { maskSecret } from './github.ts'
import { fieldsOf, isSuccess, send } from './http.ts'

import type { TailscaleServerTag } from '../domain/environment.ts'
import type { HetznerCredentials } from '../domain/platform.ts'

const OAUTH_TIMEOUT = 30_000
const API = 'https://api.tailscale.com/api/v2'
const decode = decoder(message => new Error(`Tailscale: ${message}`))

export type Credentials = Pick<
	HetznerCredentials,
	'tailscaleId' | 'tailscaleSecret'
>

async function accessToken(credentials: Credentials): Promise<string> {
	const oauth = await fetch(`${API}/oauth/token`, {
		method: 'POST',
		body: new URLSearchParams({
			client_id: credentials.tailscaleId,
			client_secret: credentials.tailscaleSecret,
		}),
		redirect: 'error',
		signal: AbortSignal.timeout(OAUTH_TIMEOUT),
	})
	if (!oauth.ok)
		throw new Error(
			`Tailscale refused the VPS bootstrap OAuth client (HTTP ${oauth.status})`,
		)
	const parsed: unknown = await oauth.json()
	const token = decode.string(
		decode.record(parsed, 'OAuth reply'),
		'access_token',
	)
	maskSecret(token)
	return token
}

export async function serverJoinKey(
	credentials: Credentials,
	hostname: string,
	tags: readonly TailscaleServerTag[],
): Promise<string> {
	if (!tags.length)
		throw new Error(`Tailscale: no server tags specified for ${hostname}`)
	const token = await accessToken(credentials)
	const reply = await send({
		method: 'POST',
		url: `${API}/tailnet/-/keys`,
		headers: { authorization: `Bearer ${token}` },
		body: {
			capabilities: {
				devices: {
					create: {
						reusable: false,
						ephemeral: false,
						preauthorized: true,
						tags,
					},
				},
			},
			expirySeconds: 3600,
			description: `Bootstrap ${hostname}`,
		},
	})
	if (!isSuccess(reply))
		throw new Error(
			`Tailscale refused to create a join key for ${hostname} (HTTP ${reply.status})`,
		)
	const key = decode.string(fieldsOf(reply, 'Tailscale'), 'key')
	if (!/^tskey-auth-[\w-]+$/.test(key))
		throw new Error('Tailscale returned an invalid VPS join key')
	maskSecret(key)
	return key
}
