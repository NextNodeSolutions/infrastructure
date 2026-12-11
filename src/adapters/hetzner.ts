import { isIPv4 } from 'node:net'

import { decoder } from '../domain/decode.ts'
import { cloudInit } from '../domain/hetzner-bootstrap.ts'
import {
	HETZNER_PROVIDER,
	RANDOM_PROVIDER,
	VPS_IMAGE,
} from '../domain/hetzner-platform.ts'

import { maskSecret } from './github.ts'
import { recoverMissingCanary } from './hetzner-recovery.ts'
import { fieldsOf, isSuccess, send } from './http.ts'
import { openStack } from './pulumi.ts'
import { serverJoinKey } from './tailscale-keys.ts'

import type * as HCloud from '@pulumi/hcloud'
import type { VpsAssignment } from '../domain/hetzner-assignment.ts'
import type { HetznerCredentials } from '../domain/platform.ts'
import type { Reply } from './http.ts'
import type { StackConfiguration } from './pulumi.ts'

const CHALLENGE_LENGTH = 48
const API = 'https://api.hetzner.cloud/v1'
const PROTECTED = { protect: true, retainOnDelete: true }
const PUBLIC = ['0.0.0.0/0', '::/0']
const decode = decoder(message => new Error(`Hetzner: ${message}`))

export type Vps = {
	readonly id: string
	readonly ip: string
	readonly hostname: string
	readonly challenge: string
}

export type Provision = StackConfiguration & {
	readonly credentials: HetznerCredentials
	readonly assignment: VpsAssignment
	readonly hostProgram: string
}

function readHetzner(configuration: Provision, path: string): Promise<Reply> {
	return send({
		method: 'GET',
		url: `${API}/${path}`,
		headers: {
			authorization: `Bearer ${configuration.credentials.hetznerToken}`,
		},
	})
}

async function matchingServer(
	configuration: Provision,
): Promise<ReturnType<typeof decode.record> | undefined> {
	const { assignment } = configuration
	const reply = await readHetzner(
		configuration,
		`servers?name=${encodeURIComponent(assignment.name)}`,
	)
	if (!isSuccess(reply))
		throw new Error(
			`Hetzner refused to look up VPS ${assignment.id} (HTTP ${reply.status})`,
		)
	const [server, ...others] = decode.records(
		fieldsOf(reply, 'Hetzner'),
		'servers',
	)
	if (others.length)
		throw new Error(
			`Hetzner returned multiple servers named ${assignment.name}`,
		)
	return server
}

function decodeVps(
	configuration: Provision,
	server: ReturnType<typeof decode.record> | undefined,
	id: unknown,
	challenge: unknown,
): Vps {
	const { assignment } = configuration
	if (
		!server ||
		String(server.id) !== id ||
		server.name !== assignment.name
	) {
		throw new Error(
			`Hetzner VPS ${assignment.id} does not match the recorded server. Inspect its Pulumi stack and project`,
		)
	}
	const type = decode.record(server.server_type, 'server type')
	const location = decode.record(server.location, 'server location')
	const protection = decode.record(server.protection, 'server protection')
	if (
		type.name !== assignment.serverType ||
		location.name !== assignment.location ||
		protection.delete !== true ||
		protection.rebuild !== true
	) {
		throw new Error(
			`Hetzner VPS ${assignment.id} differs from its platform assignment or lacks deletion and rebuild protection`,
		)
	}
	const network = decode.record(server.public_net, 'public network')
	const address = decode.record(network.ipv4, 'public IPv4')
	const ip = decode.string(address, 'ip')
	if (
		typeof id !== 'string' ||
		typeof challenge !== 'string' ||
		challenge.length !== CHALLENGE_LENGTH ||
		!/^[a-zA-Z0-9]+$/.test(challenge) ||
		!isIPv4(ip)
	) {
		throw new Error(
			`Hetzner VPS ${assignment.id} has invalid provisioning outputs`,
		)
	}
	maskSecret(challenge)
	return { id, ip, hostname: assignment.name, challenge }
}

export async function provisionVps(configuration: Provision): Promise<Vps> {
	const { assignment } = configuration
	const stack = await openStack(configuration, [
		HETZNER_PROVIDER,
		RANDOM_PROVIDER,
	])
	const outputs = await stack.outputs()
	const existing = await matchingServer(configuration)
	const recordedId: unknown = outputs.serverId?.value
	if (
		outputs.serverId &&
		(existing ||
			!(await recoverMissingCanary(
				assignment.id,
				recordedId,
				stack,
				path => readHetzner(configuration, path),
			)))
	)
		return decodeVps(
			configuration,
			existing,
			recordedId,
			outputs.challenge?.value,
		)
	if (existing)
		throw new Error(
			`A server named ${assignment.name} is already present without a completed platform stack. Inspect the stack before retrying`,
		)
	const updated = await stack.up({
		program: () => createServer(configuration),
	})
	return decodeVps(
		configuration,
		await matchingServer(configuration),
		updated.outputs.serverId?.value,
		updated.outputs.challenge?.value,
	)
}

async function createServer({
	assignment,
	credentials,
	hostProgram,
}: Provision): Promise<Record<string, unknown>> {
	const [hcloud, random, pulumi, authKey] = await Promise.all([
		import('@pulumi/hcloud'),
		import('@pulumi/random'),
		import('@pulumi/pulumi'),
		serverJoinKey(credentials, assignment.name),
	])
	const provider = new hcloud.Provider('hetzner', {
		token: pulumi.secret(credentials.hetznerToken),
	})
	const nonce = new random.RandomPassword(
		'bootstrap-challenge',
		{ length: CHALLENGE_LENGTH, special: false },
		PROTECTED,
	)
	const firewall = makeFirewall(hcloud, provider, assignment.name)
	const server = new hcloud.Server(
		'vps',
		{
			name: assignment.name,
			serverType: assignment.serverType,
			location: assignment.location,
			image: VPS_IMAGE,
			publicNets: [{ ipv4Enabled: true, ipv6Enabled: false }],
			firewallIds: [firewall.id.apply(Number)],
			deleteProtection: true,
			rebuildProtection: true,
			userData: pulumi.secret(
				nonce.result.apply(challenge =>
					cloudInit(assignment.name, authKey, challenge, hostProgram),
				),
			),
		},
		{
			provider,
			...PROTECTED,
			ignoreChanges: ['userData', 'image', 'sshKeys'],
		},
	)
	return { serverId: server.id, challenge: pulumi.secret(nonce.result) }
}

function makeFirewall(
	hcloud: typeof HCloud,
	provider: HCloud.Provider,
	name: string,
): HCloud.Firewall {
	return new hcloud.Firewall(
		'web',
		{
			name,
			rules: ['80', '443'].map(port => ({
				direction: 'in',
				protocol: 'tcp',
				port,
				sourceIps: PUBLIC,
			})),
		},
		{ provider, ...PROTECTED },
	)
}
