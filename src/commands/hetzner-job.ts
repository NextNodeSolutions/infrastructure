import { lstatSync, readdirSync } from 'node:fs'
import { join } from 'node:path'

import { parseJson, readJsonFile } from '../adapters/files.ts'
import { readFileAt } from '../adapters/github-api.ts'
import { ARTIFACT, imageArchive } from '../domain/artifact.ts'
import { PRODUCTION } from '../domain/environment.ts'
import {
	assignedVps,
	VPS_ASSIGNMENTS_FILE,
} from '../domain/hetzner-assignment.ts'
import { isExternalOwner } from '../domain/platform.ts'

import type { GitHub } from '../adapters/github-api.ts'
import type { HetznerDeclaration } from '../domain/declaration.ts'
import type { Deployable } from '../domain/deployable.ts'
import type { VpsAssignment } from '../domain/hetzner-assignment.ts'
import type { DeployEvent, RunRepository } from '../domain/occasion.ts'

const MAX_HOST_LABEL_LENGTH = 63

export function readAssignments(root: string): unknown {
	return readJsonFile(join(root, VPS_ASSIGNMENTS_FILE), VPS_ASSIGNMENTS_FILE)
}

export function assignedTarget(
	config: unknown,
	event: Pick<RunRepository, 'owner' | 'repositoryId'>,
	deployable: Deployable,
	declaration: HetznerDeclaration,
): VpsAssignment {
	const assignment = assignedVps(
		config,
		event.repositoryId,
		deployable,
		declaration,
	)
	if (!isExternalOwner(event.owner)) return assignment
	const environment = deployable.environment ?? PRODUCTION
	const id = `external-${event.repositoryId}-${environment}-${assignment.id}`
	const name = `nextnode-vps-${id}`
	if (name.length > MAX_HOST_LABEL_LENGTH)
		throw new Error(
			'Use a shorter deploy.vps ID for the external VPS hostname',
		)
	return { ...assignment, id, name, environments: [environment] }
}

export async function committedAssignments(
	root: string,
	api: GitHub,
	event: DeployEvent,
): Promise<unknown> {
	if (!isExternalOwner(event.owner)) return readAssignments(root)
	const raw = await readFileAt(api, VPS_ASSIGNMENTS_FILE, event.headSha)
	return parseJson(raw, VPS_ASSIGNMENTS_FILE)
}

export function refuseUnexpectedImages(
	directory: string,
	{ services }: HetznerDeclaration,
): void {
	const files = readdirSync(directory)
	if (files.length !== 1 || files[0] !== ARTIFACT.images)
		throw new Error('A Hetzner build must leave just the image archives')
	const images = readdirSync(join(directory, ARTIFACT.images))
	if (images.length !== services.length)
		throw new Error(
			'A Hetzner build must leave one image archive per declared service',
		)
	for (const service of services) {
		const archive = lstatSync(join(directory, imageArchive(service.name)), {
			throwIfNoEntry: false,
		})
		if (!archive?.isFile() || archive.size <= 0)
			throw new Error(
				`The build did not leave an image archive for ${service.name}`,
			)
	}
}
