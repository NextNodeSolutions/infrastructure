import { decoder } from './decode.ts'
import { declarationFile } from './deployable.ts'
import {
	DEPLOY_ENVIRONMENTS,
	isDeployEnvironment,
	PRODUCTION,
} from './environment.ts'
import { refusal } from './refusal.ts'

import type { HetznerDeclaration } from './declaration.ts'
import type { Fields } from './decode.ts'
import type { Deployable } from './deployable.ts'
import type { DeployEnvironment } from './environment.ts'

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
	readonly environments: readonly DeployEnvironment[]
	readonly location: (typeof LOCATIONS)[number]
	readonly serverType: (typeof SERVER_TYPES)[number]
}

function decodeAssignmentEnvironments(
	raw: readonly string[],
	id: string,
): readonly DeployEnvironment[] {
	if (!raw.length) {
		throw new Error(
			`${VPS_ASSIGNMENTS_FILE}: ${id}.environments must list at least one environment`,
		)
	}
	const environments: DeployEnvironment[] = []
	for (const entry of raw) {
		if (!isDeployEnvironment(entry)) {
			throw new Error(
				`${VPS_ASSIGNMENTS_FILE}: ${id}.environments must list values from ${DEPLOY_ENVIRONMENTS.join(', ')}`,
			)
		}
		if (environments.includes(entry)) {
			throw new Error(
				`${VPS_ASSIGNMENTS_FILE}: ${id}.environments must not repeat ${entry}`,
			)
		}
		environments.push(entry)
	}
	return environments
}

function decodeAssignmentEntry(
	assignment: Fields,
	id: string,
): VpsAssignment & { readonly repositories: Fields } {
	decode.onlyKeys(
		assignment,
		['environments', 'location', 'server_type', 'repositories'],
		id,
	)
	return {
		id,
		name: `nextnode-vps-${id}`,
		environments: decodeAssignmentEnvironments(
			decode.strings(assignment, 'environments', `${id}.environments`),
			id,
		),
		location: decode.oneOf(assignment, 'location', LOCATIONS),
		serverType: decode.oneOf(assignment, 'server_type', SERVER_TYPES),
		repositories: decode.record(
			assignment.repositories,
			`${id}.repositories`,
		),
	}
}

function checkRepositoryHostname(
	entry: VpsAssignment & { readonly repositories: Fields },
	repositoryId: string,
	target: {
		readonly file: string
		readonly environment: DeployEnvironment
		readonly hostname: string
	},
): void {
	const { file, environment, hostname } = target
	if (!entry.environments.includes(environment)) {
		throw refusal(
			file,
			`VPS ${entry.id} serves ${entry.environments.join(', ')} and not ${environment}. Have the platform maintainer enable ${environment} on ${entry.id} or assign another VPS`,
		)
	}
	const repoAssignments = decode.optionalRecord(
		entry.repositories,
		repositoryId,
	)
	const unassigned = `${hostname} is not assigned to this repository for ${environment} on VPS ${entry.id}. Have the platform maintainer approve the hostname`
	if (!repoAssignments) throw refusal(file, unassigned)
	decode.onlyKeys(
		repoAssignments,
		entry.environments,
		`${entry.id}.repositories.${repositoryId}`,
	)
	const hostnames = decode.strings(
		repoAssignments,
		environment,
		`${entry.id}.repositories.${repositoryId}.${environment}`,
	)
	if (!hostnames.includes(hostname)) throw refusal(file, unassigned)
}

export function assignedVps(
	config: unknown,
	repositoryId: string,
	deployable: Deployable,
	declaration: HetznerDeclaration,
): VpsAssignment {
	const file = declarationFile(deployable.directory)
	const id = declaration.vps
	const assignments = decode.record(config, 'VPS assignments')
	const assignment = decode.optionalRecord(assignments, id)
	if (!assignment)
		throw refusal(
			file,
			`deploy.vps refers to an unknown assignment ${id}. Have the platform maintainer register it`,
		)
	const entry = decodeAssignmentEntry(assignment, id)
	checkRepositoryHostname(entry, repositoryId, {
		file,
		environment: deployable.environment ?? PRODUCTION,
		hostname: declaration.hostname,
	})
	const { repositories: _repositories, ...assigned } = entry
	return assigned
}
