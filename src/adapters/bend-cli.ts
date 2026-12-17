import { createHash } from 'node:crypto'
import { createWriteStream } from 'node:fs'
import { rm } from 'node:fs/promises'
import { delimiter, join } from 'node:path'
import { pipeline } from 'node:stream/promises'

import {
	BEND_BIN_SEGMENTS,
	bendToolchain,
	unpackBend,
	unpackLean,
} from '../domain/bend-cli.ts'

import { emptyDirectory, scratchDirectory } from './artifact-files.ts'
import { inGroup } from './github.ts'
import { stream } from './processes.ts'

import type { BendVersion, ReleaseArchive } from '../domain/bend-cli.ts'
import type { Command } from '../domain/commands.ts'
import type { ToolEnvironment } from './environment.ts'

const DOWNLOAD_TIMEOUT_MS = 300_000
const SYSTEM_PATH = ['/usr/local/bin', '/usr/bin', '/bin']

async function downloadArchive(
	{ archive, sha256 }: ReleaseArchive,
	path: string,
): Promise<void> {
	const signal = AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS)
	const response = await fetch(archive, { signal })
	if (!response.ok || !response.body) {
		throw new Error(
			`Downloading ${archive} answered HTTP ${response.status} without a usable archive`,
		)
	}
	const hash = createHash('sha256')
	await pipeline(
		response.body,
		async function* hashChunks(
			chunks: AsyncIterable<Uint8Array>,
		): AsyncGenerator<Uint8Array> {
			for await (const chunk of chunks) {
				hash.update(chunk)
				yield chunk
			}
		},
		createWriteStream(path, { flags: 'wx' }),
		{ signal },
	)
	const digest = hash.digest('hex')
	if (digest !== sha256) {
		throw new Error(
			`The archive at ${archive} has the digest ${digest}, and the program pins ${sha256}: the archive was not extracted`,
		)
	}
}

async function installArchive(
	release: ReleaseArchive,
	directory: string,
	unpack: (archive: string, directory: string) => Command,
	environment: ToolEnvironment,
): Promise<void> {
	const path = join(directory, 'release-archive')
	try {
		await downloadArchive(release, path)
		await stream(unpack(path, directory), directory, environment)
	} finally {
		await rm(path, { force: true })
	}
}

export async function bendEnvironment(
	version: BendVersion,
): Promise<ToolEnvironment> {
	const platform = `${process.platform}-${process.arch}`
	const { bend, lean } = bendToolchain(version, platform)
	const root = scratchDirectory('nextnode-bend')
	const home = emptyDirectory(join(root, 'home'))
	const leanDirectory = emptyDirectory(join(root, 'lean'))
	const system = { HOME: home, PATH: SYSTEM_PATH.join(delimiter) }
	await inGroup(`Install Bend ${version}`, () =>
		installArchive(bend, root, unpackBend, system),
	)
	await inGroup('Install Lean for BendTT', () =>
		installArchive(lean, leanDirectory, unpackLean, system),
	)
	return {
		HOME: home,
		PATH: [
			join(root, ...BEND_BIN_SEGMENTS),
			join(leanDirectory, 'bin'),
			...SYSTEM_PATH,
		].join(delimiter),
	}
}
