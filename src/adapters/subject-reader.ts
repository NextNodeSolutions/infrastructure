import { declarationFile } from '../domain/deployable.ts'
import { manifestFile } from '../domain/manifest.ts'
import { subjectFor, subjectsOf } from '../domain/subject.ts'

import { parseJson } from './files.ts'
import { parseToml } from './toml.ts'

import type { DeployEnvironment } from '../domain/environment.ts'
import type { Sources, Subject } from '../domain/subject.ts'

export type ReadFile = (file: string) => Promise<string>

async function readSources(
	directory: string,
	read: ReadFile,
): Promise<Sources> {
	const file = declarationFile(directory)
	const manifest = manifestFile(directory)
	const [tomlText, manifestText] = await Promise.all([
		read(file),
		read(manifest),
	])
	return {
		toml: await parseToml(tomlText, file),
		manifest: parseJson(manifestText, manifest),
	}
}

// Expands one nextnode.toml into one target per enabled environment (or one package).
export async function subjectsFrom(
	repository: string,
	directory: string,
	read: ReadFile,
): Promise<readonly Subject[]> {
	return subjectsOf(repository, directory, await readSources(directory, read))
}

// Resolves one nextnode.toml for one specific environment (or undefined for packages).
export async function subjectForFrom(
	repository: string,
	directory: string,
	read: ReadFile,
	environment: DeployEnvironment | undefined,
): Promise<Subject> {
	return subjectFor(
		repository,
		directory,
		await readSources(directory, read),
		environment,
	)
}
