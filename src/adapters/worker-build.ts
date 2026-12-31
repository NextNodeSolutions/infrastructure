import { createHash } from 'node:crypto'
import { createWriteStream } from 'node:fs'
import { rm } from 'node:fs/promises'
import { delimiter, join } from 'node:path'
import { pipeline } from 'node:stream/promises'

import { refusal } from '../domain/refusal.ts'
import {
	addWasmTargetCommand,
	installWorkerBuildCommand,
	runWorkerBuildCommand,
	unpackWorkerBuildCommand,
	validateCargoLockCommand,
} from '../domain/worker-build.ts'

import { emptyDirectory, scratchDirectory } from './artifact-files.ts'
import { inGroup } from './github.ts'
import { attempt, stream } from './processes.ts'

import type { WorkerBuildRelease } from '../domain/worker-build.ts'
import type { RustWorker } from './cargo-worker.ts'
import type { ToolEnvironment } from './environment.ts'

const DOWNLOAD_TIMEOUT_MS = 300_000

type RustWorkerToolchain = {
	readonly program: string
	readonly environment: ToolEnvironment
}

async function downloadCrateArchive(
	release: WorkerBuildRelease,
	destination: string,
): Promise<void> {
	const signal = AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS)
	const response = await fetch(release.archive, {
		redirect: 'manual',
		signal,
	})
	if (!response.ok || !response.body) {
		throw new Error(
			`Downloading ${release.archive} answered HTTP ${response.status} without a usable archive`,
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
		createWriteStream(destination, { flags: 'wx' }),
		{ signal },
	)
	const digest = hash.digest('hex')
	if (digest !== release.sha256) {
		throw new Error(
			`The archive at ${release.archive} has the digest ${digest}, and the program pins ${release.sha256}: the archive was not extracted`,
		)
	}
}

async function installPinnedWorkerBuild(
	release: WorkerBuildRelease,
	scratch: string,
	environment: ToolEnvironment,
): Promise<string> {
	const archive = join(scratch, 'worker-build.crate')
	const source = emptyDirectory(join(scratch, 'source'))
	const installRoot = emptyDirectory(join(scratch, 'install'))
	const targetDir = emptyDirectory(join(scratch, 'target'))
	try {
		await downloadCrateArchive(release, archive)
		await stream(
			unpackWorkerBuildCommand(archive, source),
			scratch,
			environment,
		)
	} finally {
		await rm(archive, { force: true })
	}
	await stream(installWorkerBuildCommand(source, installRoot), source, {
		...environment,
		CARGO_TARGET_DIR: targetDir,
	})
	return join(installRoot, 'bin')
}

export async function prepareRustWorkerToolchain(
	crateDirectory: string,
	{ release, lockFile }: RustWorker,
	environment: ToolEnvironment,
): Promise<RustWorkerToolchain> {
	// worker-build resolves Cargo metadata before it forwards --locked to the compiler.
	await inGroup('Verify Cargo.lock', async () => {
		const cargo = await attempt(validateCargoLockCommand(), crateDirectory)
		if (!cargo.isSuccess)
			throw refusal(
				lockFile,
				`Cargo could not resolve the committed lockfile: ${cargo.complaint.trim()}`,
			)
	})
	const scratch = scratchDirectory('nextnode-worker-build')
	await inGroup('Install wasm32-unknown-unknown target', () =>
		stream(addWasmTargetCommand(), crateDirectory, environment),
	)
	const binDirectory = await inGroup(
		`Install worker-build ${release.version}`,
		() => installPinnedWorkerBuild(release, scratch, environment),
	)
	return {
		program: join(binDirectory, 'worker-build'),
		environment: {
			...environment,
			PATH: [binDirectory, environment.PATH]
				.filter(Boolean)
				.join(delimiter),
		},
	}
}

export async function buildRustWorker(
	crateDirectory: string,
	toolchain: RustWorkerToolchain,
): Promise<void> {
	await inGroup('Build the Rust Worker', () =>
		stream(
			runWorkerBuildCommand(toolchain.program),
			crateDirectory,
			toolchain.environment,
		),
	)
}
