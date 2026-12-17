import { existsSync, readFileSync, realpathSync, statSync } from 'node:fs'
import { isAbsolute, join, relative, sep } from 'node:path'

import { decodeManifest, MANIFEST_FILE } from '../domain/manifest.ts'
import { Refusal, refusal } from '../domain/refusal.ts'

import type { Manifest } from '../domain/manifest.ts'

export function hasFile(path: string): boolean {
	return existsSync(path)
}

export function readOptionalFile(path: string): string | undefined {
	if (!hasFile(path)) return undefined
	return readFileSync(path, 'utf8')
}

export function fileHasLine(path: string, line: string): boolean {
	return (
		hasFile(path) &&
		readFileSync(path, 'utf8')
			.split(/\r?\n/)
			.some(fileLine => fileLine.trim() === line)
	)
}

export function parseJson(text: string, file: string): unknown {
	try {
		const parsed: unknown = JSON.parse(text)
		return parsed
	} catch (failure: unknown) {
		throw new Refusal(file, `${file} is not valid JSON`, { cause: failure })
	}
}

export function readJsonFile(path: string, file: string): unknown {
	return parseJson(readFileSync(path, 'utf8'), file)
}

export function readManifest(
	root: string,
	file: string = MANIFEST_FILE,
): Manifest {
	return decodeManifest(readJsonFile(join(root, file), file), file)
}

// A repo-declared check target must exist and stay strictly inside the checkout after
// resolving symbolic links, so a link cannot point a check outside the repository.
function confinedRepoPath(
	project: string,
	declared: string,
	file: string,
): string {
	const source = join(project, declared)
	if (!existsSync(source)) {
		throw refusal(file, `${declared} does not exist in the repository`)
	}
	const resolved = relative(realpathSync(project), realpathSync(source))
	if (
		resolved === '' ||
		isAbsolute(resolved) ||
		resolved === '..' ||
		resolved.startsWith(`..${sep}`)
	) {
		throw refusal(file, `${declared} resolves outside the repository`)
	}
	return source
}

export function confinedRepoFile(
	project: string,
	declared: string,
	file: string,
): string {
	const source = confinedRepoPath(project, declared, file)
	if (!statSync(source).isFile()) {
		throw refusal(file, `${declared} must be a regular file`)
	}
	return source
}

export function confinedRepoDirectory(
	project: string,
	declared: string,
	file: string,
): string {
	const source = confinedRepoPath(project, declared, file)
	if (!statSync(source).isDirectory()) {
		throw refusal(file, `${declared} must be a directory`)
	}
	return source
}
