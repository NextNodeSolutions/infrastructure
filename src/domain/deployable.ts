import { NEXTNODE_FILE } from './declaration.ts'
import { decoder } from './decode.ts'
import { fileIn, ROOT_DIRECTORY } from './directory.ts'
import { EXECUTORS } from './executor.ts'
import { refusal } from './refusal.ts'

import type { Declaration } from './declaration.ts'
import type { Executor } from './executor.ts'

// One nextnode.toml, named once: the name is the Worker, the GitHub environment that
// records its deployments, the Pulumi stack and the artifact that carries its build.
export type Deployable = {
	readonly name: string
	readonly kind: Declaration['kind']
	readonly directory: string
	readonly package: string
}

export type Placement = {
	readonly repository: string
	readonly directory: string
	readonly package: string
}

// What discovery hands to a job of the matrix. The release job reads the directory, and
// the other directories that declare in the repository, as a request: it derives
// everything else from the commit.
export type DeployEntry = Deployable & {
	readonly executor: Executor
	readonly siblings: readonly string[]
}

const KIND_OF: { readonly [Kind in Declaration['kind']]: Kind } = {
	worker: 'worker',
	package: 'package',
	hetzner: 'hetzner',
}
const KINDS = Object.values(KIND_OF)
const NAME = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/
const SCOPE = /^@[^/]+\//
const DIRECTORY = /^(?:\.|[A-Za-z0-9._-]+(?:\/[A-Za-z0-9._-]+)*)$/

export function unscoped(packageName: string): string {
	return packageName.replace(SCOPE, '')
}

function isInsideRepository(directory: string): boolean {
	return DIRECTORY.test(directory) && !directory.split('/').includes('..')
}

export function declarationFile(directory: string): string {
	return fileIn(directory, NEXTNODE_FILE)
}

export function deployableFor(
	placement: Placement,
	kind: Declaration['kind'],
): Deployable {
	const { repository, directory } = placement
	const file = declarationFile(directory)
	const isRoot = directory === ROOT_DIRECTORY
	if (!isRoot && placement.package === '') {
		throw refusal(
			file,
			`the package.json beside it must have a name, which names what is deployed`,
		)
	}
	const name = (
		isRoot ? repository : `${repository}-${unscoped(placement.package)}`
	).toLowerCase()
	if (!NAME.test(name)) {
		throw refusal(
			file,
			`it would deploy as ${name}, and a name takes lowercase letters, digits and dashes, 63 at most. Rename the package or the repository`,
		)
	}
	return { name, kind, directory, package: placement.package }
}

// Two packages of a workspace can derive one name, `@a/web` and `@b/web` alike, and one
// name is one Worker, one environment and one stack.
export function refuseSharedNames(deployables: readonly Deployable[]): void {
	const [clash] = deployables.flatMap((later, index) =>
		deployables
			.slice(0, index)
			.filter(earlier => earlier.name === later.name)
			.map(earlier => ({ earlier, later })),
	)
	if (!clash) return
	const { earlier, later } = clash
	const file = declarationFile(later.directory)
	throw refusal(
		file,
		`the package ${later.package} would deploy as ${later.name}, like the package ${earlier.package} in ${earlier.directory}. Rename one of them, so that each deploys under a name of its own`,
	)
}

export function decodeDeployEntry(
	parsed: unknown,
	source: string,
): DeployEntry {
	const invalid = (message: string): Error =>
		new Error(`${source}: ${message}`)
	const decode = decoder(invalid)
	const fields = decode.record(parsed, source)
	const kind = decode.oneOf(fields, 'kind', KINDS)
	const executor = decode.oneOf(fields, 'executor', EXECUTORS)
	const directory = decode.string(fields, 'directory')
	if (!isInsideRepository(directory))
		throw invalid('directory must be a path inside the repository')
	const siblings = decode.strings(fields, 'siblings')
	if (!siblings.every(isInsideRepository))
		throw invalid('siblings must be paths inside the repository')
	return {
		name: decode.string(fields, 'name'),
		kind,
		directory,
		package: decode.string(fields, 'package'),
		executor,
		siblings,
	}
}
