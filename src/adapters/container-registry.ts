import { writeFileSync } from 'node:fs'
import { join } from 'node:path'

import { decoder } from '../domain/decode.ts'
import { CRANE } from '../domain/hetzner-platform.ts'

import { scratchDirectory } from './artifact-files.ts'
import { requiredVariable, toolEnvironment } from './environment.ts'
import { parseJson } from './files.ts'
import { stream, withInput } from './processes.ts'
import { pinnedArchive } from './pulumi-cli.ts'

import type { ToolEnvironment } from './environment.ts'

export type Registry = {
	readonly directory: string
	readonly environment: ToolEnvironment
}

export type Image = {
	readonly reference: string
	readonly archive: string
	readonly configDigest: string
}

const DIGEST = /^sha256:[a-f0-9]{64}$/
const REGISTRY = 'ghcr.io'
const decode = decoder(message => new Error(`GHCR manifest: ${message}`))
const REGISTRY_TIMEOUT = 300_000

function crane(
	registry: Registry,
	args: readonly string[],
	input: readonly string[] = [],
): Promise<string> {
	return withInput(
		{ program: join(registry.directory, 'crane'), args },
		{
			cwd: registry.directory,
			environment: registry.environment,
			input,
			timeoutMs: REGISTRY_TIMEOUT,
		},
	)
}

export async function connectRegistry(token: string): Promise<Registry> {
	const directory = scratchDirectory('registry')
	const archive = join(directory, 'crane.tar.gz')
	writeFileSync(archive, await pinnedArchive(CRANE.url, CRANE.sha256))
	const environment = toolEnvironment({ DOCKER_CONFIG: directory })
	await stream(
		{ program: 'tar', args: ['-xzf', archive, 'crane'] },
		directory,
		environment,
	)
	const registry = { directory, environment }
	await crane(
		registry,
		[
			'auth',
			'login',
			REGISTRY,
			'--username',
			requiredVariable('GITHUB_ACTOR'),
			'--password-stdin',
		],
		[token],
	)
	return registry
}

export async function publishImage(
	registry: Registry,
	archive: string,
	imageName: string,
	revision: string,
): Promise<Image> {
	const repository = `${REGISTRY}/${imageName.toLowerCase()}`
	const tagged = `${repository}:${revision}`
	const reference = (await crane(registry, ['push', archive, tagged])).trim()
	const prefix = `${repository}@`
	if (
		!reference.startsWith(prefix) ||
		!DIGEST.test(reference.slice(prefix.length))
	) {
		throw new Error(
			`GHCR did not report an immutable digest for ${repository}`,
		)
	}
	const manifest = await crane(registry, ['manifest', reference])
	const fields = decode.record(
		parseJson(manifest, 'GHCR manifest'),
		'manifest',
	)
	const config = decode.record(fields.config, 'image configuration')
	const configDigest = decode.string(config, 'digest')
	if (!DIGEST.test(configDigest))
		throw new Error('GHCR reported an invalid image configuration digest')
	const staged = `${archive}.verified`
	await crane(registry, ['pull', reference, staged])
	return { reference, archive: staged, configDigest }
}
