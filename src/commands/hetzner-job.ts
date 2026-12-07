import { lstatSync, readdirSync } from 'node:fs'
import { join } from 'node:path'

import { readJsonFile } from '../adapters/files.ts'
import { ARTIFACT, imageArchive } from '../domain/artifact.ts'
import {
	assignedVps,
	VPS_ASSIGNMENTS_FILE,
} from '../domain/hetzner-assignment.ts'

import type { HetznerDeclaration } from '../domain/declaration.ts'
import type { VpsAssignment } from '../domain/hetzner-assignment.ts'
import type { PullRequestEvent } from '../domain/occasion.ts'
import type { Subject } from '../domain/subject.ts'

export function assignedTarget(
	root: string,
	event: PullRequestEvent,
	subject: Subject,
	declaration: HetznerDeclaration,
): VpsAssignment {
	return assignedVps(
		readJsonFile(join(root, VPS_ASSIGNMENTS_FILE), VPS_ASSIGNMENTS_FILE),
		event.repositoryId,
		subject.deployable,
		declaration,
	)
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
