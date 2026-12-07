import { decoder } from './decode.ts'
import { declarationFile } from './deployable.ts'
import { validLabel } from './hetzner-services.ts'
import { refusal } from './refusal.ts'

import type { HetznerDeclaration } from './declaration.ts'
import type { Deployable } from './deployable.ts'

export const VPS_ASSIGNMENTS_FILE = 'vps-assignments.json'
const LOCATIONS = ['fsn1', 'nbg1', 'hel1'] as const
const SERVER_TYPES = [
	'cx23',
	'cx33',
	'cx43',
	'cpx22',
	'cpx32',
	'cpx42',
] as const
const decode = decoder(
	message => new Error(`${VPS_ASSIGNMENTS_FILE}: ${message}`),
)

export type VpsAssignment = {
	readonly id: string
	readonly name: string
	readonly location: (typeof LOCATIONS)[number]
	readonly serverType: (typeof SERVER_TYPES)[number]
}

export function assignedVps(
	config: unknown,
	repositoryId: string,
	deployable: Deployable,
	declaration: HetznerDeclaration,
): VpsAssignment {
	const file = declarationFile(deployable.directory)
	const id = declaration.vps
	if (!validLabel(id))
		throw refusal(file, 'deploy.vps is not a valid VPS assignment ID')
	const assignments = decode.record(config, 'VPS assignments')
	const assignment = decode.optionalRecord(assignments, id)
	if (!assignment)
		throw refusal(
			file,
			`deploy.vps refers to an unknown assignment ${id}. Have the platform maintainer register it`,
		)
	decode.onlyKeys(assignment, ['location', 'server_type', 'repositories'], id)
	const repositories = decode.record(
		assignment.repositories,
		`${id}.repositories`,
	)
	const hostnames = decode.strings(repositories, repositoryId)
	if (!hostnames.includes(declaration.hostname))
		throw refusal(
			file,
			`${declaration.hostname} is not assigned to this repository on VPS ${id}. Have the platform maintainer approve the hostname`,
		)
	return {
		id,
		name: `nextnode-vps-${id}`,
		location: decode.oneOf(assignment, 'location', LOCATIONS),
		serverType: decode.oneOf(assignment, 'server_type', SERVER_TYPES),
	}
}
