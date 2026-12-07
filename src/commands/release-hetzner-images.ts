import { rmSync } from 'node:fs'
import { join } from 'node:path'

import {
	connectRegistry,
	publishImage,
} from '../adapters/container-registry.ts'
import { inGroup } from '../adapters/github.ts'
import { stageImage } from '../adapters/hetzner-ssh.ts'
import { imageArchive } from '../domain/artifact.ts'

import type { Destination } from '../adapters/hetzner-ssh.ts'
import type {
	HetznerDeclaration,
	HetznerService,
} from '../domain/declaration.ts'
import type { Fact } from '../domain/deploy-summary.ts'
import type { Subject } from '../domain/subject.ts'
import type { ReleaseContext } from './deploy-job.ts'

type ImageContext = Pick<ReleaseContext, 'event' | 'artifact'> & {
	readonly token: string
	readonly destination: Destination
	readonly project: string
}

export async function prepareImages(
	{ token, event, artifact, destination, project }: ImageContext,
	subject: Subject & { readonly declaration: HetznerDeclaration },
): Promise<{
	readonly images: ReadonlyMap<string, string>
	readonly facts: readonly Fact[]
}> {
	const registry = await connectRegistry(token)
	const publish = async ({
		name,
	}: HetznerService): Promise<readonly [string, string, string]> => {
		const image = await publishImage(
			registry,
			join(artifact, imageArchive(name)),
			`${event.owner}/${event.repository}/${subject.deployable.name}-${name}`,
			event.headSha,
		)
		return [
			name,
			await stageImage(destination, image, project, name),
			image.reference,
		]
	}
	try {
		const staged = await inGroup(
			'Publish and stage private container images',
			() =>
				subject.declaration.services.reduce<
					Promise<(readonly [string, string, string])[]>
				>(async (published, service) => {
					const images = await published
					images.push(await publish(service))
					return images
				}, Promise.resolve([])),
		)
		return {
			images: new Map(staged.map(([name, local]) => [name, local])),
			facts: staged.map(([name, , reference]): Fact => [
				`Image ${name}`,
				`\`${reference}\``,
			]),
		}
	} finally {
		rmSync(registry.directory, { recursive: true, force: true })
	}
}
