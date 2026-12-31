import { posix } from 'node:path'

import { capture, succeeds } from './processes.ts'

import type { Since } from '../domain/deploy-selection.ts'

export async function revisionAt(cwd: string): Promise<string> {
	const revision = await capture(
		{ program: 'git', args: ['rev-parse', 'HEAD'] },
		cwd,
	)
	return revision.trim()
}

export async function originUrl(cwd: string): Promise<string> {
	const url = await capture(
		{ program: 'git', args: ['remote', 'get-url', 'origin'] },
		cwd,
	)
	return url.trim()
}

// A file of that name at any depth, the root included.
export function atAnyDepth(file: string): string {
	return `:(glob)**/${file}`
}

export function literalPath(path: string): string {
	return `:(literal)${path}`
}

// Read from git's index alone, so no tool of the project runs: the listing would otherwise
// run the program a checkout's own git config names as its fsmonitor.
export async function directoriesTracking(
	file: string,
	cwd: string,
): Promise<readonly string[]> {
	const listed = await capture(
		{
			program: 'git',
			args: [
				'-c',
				'core.fsmonitor=false',
				'ls-files',
				'-z',
				'--',
				atAnyDepth(file),
			],
		},
		cwd,
	)
	return listed
		.split('\0')
		.filter(Boolean)
		.map(path => posix.dirname(path))
}

function isAncestor(
	ancestor: string,
	descendant: string,
	cwd: string,
): Promise<boolean> {
	return succeeds(
		{
			program: 'git',
			args: ['merge-base', '--is-ancestor', ancestor, descendant],
		},
		cwd,
	)
}

// Where a commit stands against the one checked out. A commit this history does not hold
// answers no to both questions, and so does one git has never seen.
export async function relationToHead(
	commit: string,
	head: string,
	cwd: string,
): Promise<Since['relation']> {
	if (commit === head) return 'same'
	if (await isAncestor(commit, head, cwd)) return 'older'
	return (await isAncestor(head, commit, cwd)) ? 'newer' : 'unrelated'
}

export async function mergeBase(baseRef: string, cwd: string): Promise<string> {
	const found = await capture(
		{ program: 'git', args: ['merge-base', `origin/${baseRef}`, 'HEAD'] },
		cwd,
	)
	return found.trim()
}

export function fileAt(
	base: string,
	path: string,
	cwd: string,
): Promise<string> {
	return capture({ program: 'git', args: ['show', `${base}:${path}`] }, cwd)
}

// Blobless checkouts hold no promisor credentials: skip rename detection so git compares
// tree entries without fetching deleted blobs.
export async function hasChangesIn(
	base: string,
	paths: readonly string[],
	cwd: string,
): Promise<boolean> {
	const names = await capture(
		{
			program: 'git',
			args: [
				'diff',
				'--no-renames',
				'--name-only',
				base,
				'HEAD',
				'--',
				...paths,
			],
		},
		cwd,
	)
	return names.trim() !== ''
}

export async function filesAt(
	base: string,
	cwd: string,
): Promise<readonly string[]> {
	const listed = await capture(
		{ program: 'git', args: ['ls-tree', '-r', '-z', '--name-only', base] },
		cwd,
	)
	return listed.split('\0').filter(Boolean)
}
