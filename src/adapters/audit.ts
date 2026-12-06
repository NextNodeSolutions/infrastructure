import { copyFileSync, mkdtempSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

import { AUDIT } from '../domain/commands.ts'
import { LOCK_FILE } from '../domain/executor.ts'
import { MANIFEST_FILE } from '../domain/manifest.ts'
import { refusal } from '../domain/refusal.ts'

import { requiredVariable } from './environment.ts'
import { hasFile } from './files.ts'
import { stream } from './processes.ts'

const STAGED_PREFIX = 'nextnode-audit-'
const EMPTY_MANIFEST = '{}\n'

// The audit runs on a copy of the lockfile beside an empty manifest, outside the project
// tree: nothing the project configures, such as a list of ignored advisories or another
// registry, reaches it.
export async function auditLockfile(project: string): Promise<void> {
	const lockfile = join(project, LOCK_FILE)
	if (!hasFile(lockfile)) {
		throw refusal(
			LOCK_FILE,
			'the security audit reads the lockfile, commit it beside package.json',
		)
	}
	const staged = mkdtempSync(
		join(requiredVariable('RUNNER_TEMP'), STAGED_PREFIX),
	)
	copyFileSync(lockfile, join(staged, LOCK_FILE))
	writeFileSync(join(staged, MANIFEST_FILE), EMPTY_MANIFEST)
	await stream(AUDIT, staged)
}
