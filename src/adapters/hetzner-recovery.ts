import { decoder } from '../domain/decode.ts'

import { inGroup } from './github.ts'
import { NOT_FOUND } from './http.ts'

import type { Stack } from '@pulumi/pulumi/automation/index.js'
import type { Reply } from './http.ts'

const CANARY_ASSIGNMENT = 'canary-hetzner'
const REMOVED_SERVER = '179368819'
const REMOVED_RESOURCES = [
	{
		collection: 'servers',
		type: 'hcloud:index/server:Server',
		id: REMOVED_SERVER,
	},
	{
		collection: 'firewalls',
		type: 'hcloud:index/firewall:Firewall',
		id: '12278706',
	},
]
const decode = decoder(message => new Error(`Canary VPS recovery: ${message}`))

export async function recoverMissingCanary(
	assignment: string,
	recordedId: unknown,
	stack: Stack,
	readHetzner: (path: string) => Promise<Reply>,
): Promise<boolean> {
	if (assignment !== CANARY_ASSIGNMENT || recordedId !== REMOVED_SERVER)
		return false
	await inGroup('Refresh missing canary VPS resources', async () => {
		await Promise.all(
			REMOVED_RESOURCES.map(async ({ collection, id }) => {
				const reply = await readHetzner(`${collection}/${id}`)
				if (reply.status !== NOT_FOUND)
					throw new Error(
						`Canary recovery requires ${collection}/${id} to be absent in Hetzner, got HTTP ${reply.status}`,
					)
			}),
		)
		const state = decode.record(
			(await stack.exportStack()).deployment,
			'VPS state',
		)
		const target = decode
			.records(state, 'resources')
			.flatMap(resource =>
				REMOVED_RESOURCES.some(
					({ type, id }) =>
						resource.type === type && resource.id === id,
				)
					? [decode.string(resource, 'urn')]
					: [],
			)
		if (target.length) await stack.refresh({ target })
	})
	return true
}
