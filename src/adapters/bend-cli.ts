import { writeFileSync } from 'node:fs'
import { delimiter, join } from 'node:path'

import {
	BEND_BIN_SEGMENTS,
	bendArchive,
	unpackBend,
} from '../domain/bend-cli.ts'

import { scratchDirectory } from './artifact-files.ts'
import { requiredVariable, toolEnvironment } from './environment.ts'
import { inGroup } from './github.ts'
import { stream } from './processes.ts'
import { pinnedArchive } from './pulumi-cli.ts'

import type { BendVersion } from '../domain/bend-cli.ts'

const SCRATCH_PREFIX = 'nextnode-bend'

// Downloads the pinned Bend release archive, verifies its SHA-256 digest before
// extracting into RUNNER_TEMP, and returns the directory containing the bend binary.
export async function installBend(version: BendVersion): Promise<string> {
	const platform = `${process.platform}-${process.arch}`
	const { archive, sha256 } = bendArchive(version, platform)
	return inGroup(`Install Bend ${version}`, async () => {
		const root = scratchDirectory(SCRATCH_PREFIX)
		const archivePath = join(root, 'bend.tar.gz')
		writeFileSync(archivePath, await pinnedArchive(archive, sha256))
		await stream(unpackBend(archivePath, root), root)
		return join(root, ...BEND_BIN_SEGMENTS)
	})
}

export function bendEnvironment(
	binDirectory: string,
): ReturnType<typeof toolEnvironment> {
	return toolEnvironment({
		PATH: [binDirectory, requiredVariable('PATH')].join(delimiter),
	})
}
