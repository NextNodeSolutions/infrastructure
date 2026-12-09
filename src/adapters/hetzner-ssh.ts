import { createHash } from 'node:crypto'
import { createReadStream } from 'node:fs'

import { decoder } from '../domain/decode.ts'
import { VPS_SSH_COMMAND } from '../domain/hetzner-platform.ts'
import { isTailnetPeer, tailnetSuffix } from '../domain/platform.ts'

import { toolEnvironment } from './environment.ts'
import { parseJson } from './files.ts'
import { writeLog } from './github.ts'
import { withInput } from './processes.ts'
import { readTailnetStatus } from './tailscale.ts'
import { until } from './wait.ts'

import type { Fields } from '../domain/decode.ts'
import type {
	RuntimePostgres,
	RuntimeService,
} from '../domain/hetzner-release.ts'
import type { Image } from './container-registry.ts'
import type { Vps } from './hetzner.ts'

const HOST_BOOT = { forMs: 480_000, everyMs: 5_000 }
const PROBE_TIMEOUT = 12_000
const RELEASE_BUDGET = 720_000
const decode = decoder(message => new Error(`Hetzner host: ${message}`))

export type Destination = {
	readonly host: string
	readonly proof: string
	readonly directory: string
}

export type VpsRelease = {
	readonly project: string
	readonly revision: string
	readonly postgres: RuntimePostgres | undefined
	readonly services: readonly RuntimeService[]
}

async function* payload(
	request: Fields,
	archive?: string,
): AsyncGenerator<string | Buffer> {
	yield `${JSON.stringify(request)}\n`
	if (archive) yield* createReadStream(archive)
}

async function invoke(
	destination: Destination,
	request: Fields,
	timeout: number,
	archive?: string,
): Promise<Fields> {
	const command = {
		program: 'tailscale',
		args: ['ssh', `deploy@${destination.host}`, VPS_SSH_COMMAND],
	}
	const response = await withInput(command, {
		cwd: destination.directory,
		environment: toolEnvironment({}),
		input: payload(request, archive),
		timeoutMs: timeout,
		proof: destination.proof,
	})
	return decode.record(parseJson(response, 'VPS reply'), 'reply')
}

export async function connectVps(
	vps: Vps,
	directory: string,
	hostProgram: string,
): Promise<Destination> {
	const proof = createHash('sha256').update(vps.challenge).digest('hex')
	const label = vps.hostname
	let failure: unknown
	const readyDestination = await until(async () => {
		const status = await readTailnetStatus()
		const host = `${label}.${tailnetSuffix(status)}`
		if (!isTailnetPeer(host, status)) return undefined
		const destination = { host, proof, directory }
		try {
			const reply = await invoke(
				destination,
				{ action: 'ready' },
				PROBE_TIMEOUT,
			)
			if (reply.ready !== true)
				throw new Error('VPS returned no readiness confirmation')
			return { destination, programDigest: reply.programDigest }
		} catch (error: unknown) {
			if (!failure)
				writeLog(
					`VPS ${label} has joined Tailscale and is still bootstrapping`,
				)
			failure = error
			return undefined
		}
	}, HOST_BOOT)
	if (!readyDestination)
		throw new Error(
			`VPS ${label} did not complete boot and identity verification within the bootstrap window. Inspect cloud-init and Tailscale SSH on the assigned VPS`,
			{ cause: failure },
		)
	const expected = createHash('sha256').update(hostProgram).digest('hex')
	if (readyDestination.programDigest !== expected)
		throw new Error(
			`VPS ${label} is running a different host program. Install the trusted release program for this workflow revision before retrying`,
		)
	return readyDestination.destination
}

export async function stageImage(
	destination: Destination,
	image: Image,
	project: string,
	service: string,
): Promise<string> {
	const separator = image.reference.lastIndexOf('@')
	const digest = image.reference.slice(separator + '@sha256:'.length)
	const localReference = `nextnode/${project}-${service}:sha-${digest}`
	const reply = await invoke(
		destination,
		{
			action: 'image',
			configDigest: image.configDigest,
			sourceReference: `${image.reference.slice(0, separator)}:i-was-a-digest`,
			localReference,
		},
		RELEASE_BUDGET,
		image.archive,
	)
	if (reply.loaded !== localReference)
		throw new Error(`VPS did not import the verified image for ${service}`)
	return localReference
}

const SLOTS = ['blue', 'green'] as const

type VpsReleaseResult = {
	readonly status: number
	readonly previous: string | null
	readonly slot: (typeof SLOTS)[number]
}

export async function deployToVps(
	destination: Destination,
	release: VpsRelease,
): Promise<VpsReleaseResult> {
	const reply = await invoke(
		destination,
		{ action: 'release', ...release },
		RELEASE_BUDGET,
	)
	if (reply.revision !== release.revision)
		throw new Error('VPS did not confirm the requested revision')
	return {
		status: decode.number(reply, 'status'),
		previous: typeof reply.previous === 'string' ? reply.previous : null,
		slot: decode.oneOf(reply, 'slot', SLOTS),
	}
}
