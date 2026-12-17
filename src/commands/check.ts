import { auditLockfile } from '../adapters/audit.ts'
import { bendEnvironment, installBend } from '../adapters/bend-cli.ts'
import { jsonVariable, requiredVariable } from '../adapters/environment.ts'
import { confinedRepoDirectory, confinedRepoFile } from '../adapters/files.ts'
import { inGroup } from '../adapters/github.ts'
import { runInOrder, stream } from '../adapters/processes.ts'
import { decodeCheckEntry } from '../domain/check-inputs.ts'
import {
	bendCheckCommand,
	cargoCheckCommands,
	checkCommands,
	INSTALL,
	pythonUnittestCommand,
	shellcheckCommand,
} from '../domain/commands.ts'
import { REPO_CHECKS_FILE } from '../domain/repo-checks.ts'

const CHECK = 'CHECK'

export async function check(): Promise<void> {
	const project = requiredVariable('GITHUB_WORKSPACE')
	const entry = decodeCheckEntry(jsonVariable(CHECK), CHECK)
	switch (entry.kind) {
		case 'audit':
			await auditLockfile(project)
			return
		case 'script':
			await inGroup('Install dependencies', () =>
				stream(INSTALL, project),
			)
			await runInOrder(checkCommands(entry), project)
			return
		case 'cargo':
			await runInOrder(cargoCheckCommands(entry.check), project)
			return
		case 'bend': {
			confinedRepoFile(project, entry.script, REPO_CHECKS_FILE)
			const binDirectory = await installBend(entry.version)
			await stream(
				bendCheckCommand(entry.script),
				project,
				bendEnvironment(binDirectory),
			)
			return
		}
		case 'python-unittest':
			confinedRepoDirectory(project, entry.directory, REPO_CHECKS_FILE)
			await stream(pythonUnittestCommand(entry.directory), project)
			return
		case 'shellcheck':
			for (const file of entry.files) {
				confinedRepoFile(project, file, REPO_CHECKS_FILE)
			}
			await stream(shellcheckCommand(entry.files), project)
			return
	}
}
