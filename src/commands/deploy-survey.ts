import { join } from 'node:path'

import { inspectRustWorker } from '../adapters/cargo-worker.ts'
import {
	declaringDirectories,
	readCheckout,
	readSubjects,
	workspaceMembers,
} from '../adapters/checkout.ts'
import { hasFile } from '../adapters/files.ts'
import { revisionAt } from '../adapters/git.ts'
import { installDependencies } from '../adapters/program-install.ts'
import { programRoot } from '../adapters/relocation.ts'
import { NEXTNODE_FILE } from '../domain/declaration.ts'
import { refuseSharedNames } from '../domain/deployable.ts'
import { linked, linksByEnvironment } from '../domain/links.ts'
import { MANIFEST_FILE } from '../domain/manifest.ts'
import { isExternalOwner } from '../domain/platform.ts'
import { refusal } from '../domain/refusal.ts'

import { planRows } from './deploy-verdicts.ts'
import { assignedTarget, readAssignments } from './hetzner-job.ts'

import type { Checkout } from '../adapters/checkout.ts'
import type { GitHub } from '../adapters/github-api.ts'
import type { PlanRow } from '../domain/deploy-summary.ts'
import type { LinksByEnvironment } from '../domain/links.ts'
import type { RunRepository } from '../domain/occasion.ts'
import type { Subject } from '../domain/subject.ts'
import type { RustWorkerSource } from './deploy-verdicts.ts'

export type Survey = {
	readonly checkout: Checkout
	readonly rows: readonly PlanRow[]
	readonly links: LinksByEnvironment
}

function hasManifest(project: string): boolean {
	if (hasFile(join(project, MANIFEST_FILE))) return true
	if (!hasFile(join(project, NEXTNODE_FILE))) return false
	throw refusal(
		NEXTNODE_FILE,
		`a repository that deploys needs a ${MANIFEST_FILE} at its root, with packageManager and engines.node`,
	)
}

function workerPackages(
	subjects: readonly Subject[],
	project: string,
	event: RunRepository,
): ReadonlyMap<string, string> {
	const packages = new Map<string, string>()
	subjects.forEach(({ deployable, declaration }) => {
		switch (declaration.kind) {
			case 'worker':
				if (declaration.main)
					packages.set(deployable.directory, deployable.package)
				break
			case 'package':
				break
			case 'hetzner':
				assignedTarget(
					readAssignments(
						isExternalOwner(event.owner) ? project : programRoot(),
					),
					event,
					deployable,
					declaration,
				)
				break
			default:
				throw new Error('Unsupported deployable declaration')
		}
	})
	return packages
}

async function inspectWorkerInputs(
	project: string,
	packages: ReadonlyMap<string, string>,
): Promise<readonly RustWorkerSource[]> {
	const inputs = await Promise.all(
		[...packages].map(async ([directory, packageName]) => {
			const rustWorker = await inspectRustWorker(project, directory)
			if (!rustWorker) return []
			return [{ packageName, inputPaths: rustWorker.inputPaths }]
		}),
	)
	return inputs.flat()
}

// What the checked-out commit declares and what each deployable target does at it, or
// nothing when the repository declares none. Plan checks out the merge GitHub builds for
// the pull request, Discover the commit it deploys. It reads the project's files and runs
// its package manager, so the job that calls it holds a token that only reads.
export async function survey(
	project: string,
	event: RunRepository,
	api: GitHub,
	route: 'deployments' | 'npm publications' = 'deployments',
): Promise<Survey | undefined> {
	if (!hasManifest(project)) return undefined
	const checkout = readCheckout(project)
	const directories = await declaringDirectories(checkout, workspaceMembers)
	if (!directories.length) return undefined
	await installDependencies(programRoot(), 'plain')
	const expanded = await Promise.all(
		directories.map(directory =>
			readSubjects(project, event.repository, directory),
		),
	)
	const declared = expanded.flat()
	refuseSharedNames(declared.map(subject => subject.deployable))
	const links = linksByEnvironment(declared)
	const subjects = declared.map(subject => {
		const env = subject.deployable.environment
		return linked(subject, (env ? links[env] : undefined) ?? {})
	})
	const packages = workerPackages(subjects, project, event)
	const rustWorkers =
		route === 'deployments'
			? await inspectWorkerInputs(project, packages)
			: []
	const rows = await planRows(subjects, {
		api,
		checkout,
		checkedOut: await revisionAt(project),
		rustWorkers,
	})
	return { checkout, rows, links }
}
