import { decoder } from '../domain/decode.ts'

import { maskSecret } from './github.ts'
import { capture } from './processes.ts'

import type { Fields } from '../domain/decode.ts'
import type { TailnetStatus } from '../domain/platform.ts'

const decode = decoder(message => new Error(`Tailscale status: ${message}`))
const STATUS_COMMAND = {
	program: 'tailscale',
	args: ['status', '--json'],
} as const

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

export function decodeTailnetStatus(printed: string): TailnetStatus {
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
