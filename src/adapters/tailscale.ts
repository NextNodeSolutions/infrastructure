import { decoder } from '../domain/decode.ts'

import { maskSecret } from './github.ts'
import { send } from './http.ts'
import { capture } from './processes.ts'
import { until } from './wait.ts'

import type { Fields } from '../domain/decode.ts'
import type { TailnetStatus } from '../domain/platform.ts'
import type { Reply, Request } from './http.ts'

const decode = decoder(message => new Error(`Tailscale status: ${message}`))
const STATUS_COMMAND = {
	program: 'tailscale',
	args: ['status', '--json'],
} as const
// A newly connected Tailscale node can take a few seconds to become visible to peers.
const REACH_PATIENCE = { everyMs: 2000, forMs: 60_000 }

function decodePeerHostnames(fields: Fields): readonly string[] {
	if (!('Peer' in fields) || fields.Peer === null) return []
	const map = decode.record(fields.Peer, 'Peer')
	return Object.values(map).flatMap(entry => {
		const peer = decode.record(entry, 'a Tailscale peer')
		const dnsName = decode.optionalString(peer, 'DNSName')
		return dnsName ? [dnsName] : []
	})
}

function decodeTailnet(fields: Fields): {
	readonly magicDnsEnabled: boolean
	readonly magicDnsSuffix: string
} {
	const current = decode.optionalRecord(fields, 'CurrentTailnet')
	if (!current) {
		return { magicDnsEnabled: false, magicDnsSuffix: '' }
	}
	const suffix = decode.optionalString(current, 'MagicDNSSuffix') ?? ''
	if (suffix) maskSecret(suffix)
	return {
		magicDnsEnabled: current.MagicDNSEnabled === true,
		magicDnsSuffix: suffix,
	}
}

function decodeTailnetStatus(printed: string): TailnetStatus {
	let parsed: unknown
	try {
		parsed = JSON.parse(printed)
	} catch (failure: unknown) {
		throw new Error('Tailscale status did not return valid JSON', {
			cause: failure,
		})
	}
	const fields = decode.record(parsed, 'the status')
	const { magicDnsEnabled, magicDnsSuffix } = decodeTailnet(fields)
	return {
		backendState: decode.string(fields, 'BackendState'),
		magicDnsEnabled,
		magicDnsSuffix,
		peerHostnames: decodePeerHostnames(fields),
	}
}

// Queries the local tailscaled daemon to verify the active tailnet and peer list before
// minting any OIDC token for the self-hosted vault.
export async function readTailnetStatus(): Promise<TailnetStatus> {
	const printed = await capture(STATUS_COMMAND, process.cwd())
	return decodeTailnetStatus(printed)
}

// Sends the first request to a tailnet service, asking again until it answers at all.
export async function sendOverTailnet(
	request: Request,
	service: string,
): Promise<Reply> {
	let lastFailure: unknown
	const answered = await until(async () => {
		try {
			return { reply: await send(request) }
		} catch (failure: unknown) {
			lastFailure = failure
			return undefined
		}
	}, REACH_PATIENCE)
	if (answered) return answered.reply
	const reason =
		lastFailure instanceof Error ? lastFailure.message : 'it did not answer'
	throw new Error(
		`${service} could not be reached over the tailnet: ${reason}`,
		{ cause: lastFailure },
	)
}
