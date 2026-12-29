import {
	atAnyDepth,
	fileAt,
	hasChangesIn,
	literalPath,
	relationToHead,
} from '../adapters/git.ts'
import { lastDeployedCommit } from '../adapters/github-deployments.ts'
import { hasVersion } from '../adapters/npm.ts'
import { listWorkspace } from '../adapters/pnpm.ts'
import { NEXTNODE_FILE } from '../domain/declaration.ts'
import { publishesToNpm } from '../domain/deploy-commands.ts'
import {
	NEVER_DEPLOYED,
	publicationVerdict,
	verdictFor,
} from '../domain/deploy-selection.ts'
import { ROOT_DIRECTORY } from '../domain/directory.ts'
import { decodeManifest, manifestFile } from '../domain/manifest.ts'
import { changedSince, ROOT_FILES } from '../domain/selection.ts'
import { publishedAs } from '../domain/subject.ts'

import type { Checkout } from '../adapters/checkout.ts'
import type { GitHub } from '../adapters/github-api.ts'
import type { Changed, Since, Verdict } from '../domain/deploy-selection.ts'
import type { PlanRow } from '../domain/deploy-summary.ts'
import type { Subject } from '../domain/subject.ts'

export type Evidence = {
	readonly api: GitHub
	readonly checkout: Checkout
	readonly checkedOut: string
	readonly rustWorkers: readonly RustWorkerSource[]
}

export type RustWorkerSource = {
	readonly packageName: string
	readonly inputPaths: readonly string[]
}

async function renamedApplication(
	applications: readonly Subject[],
	deployed: string,
	project: string,
): Promise<boolean> {
	const renamed = await Promise.all(
		applications.map(async ({ deployable, manifest }) => {
			const path = manifestFile(deployable.directory)
			if (!(await hasChangesIn(deployed, [path], project))) return false
			const previous: unknown = JSON.parse(
				await fileAt(deployed, path, project),
			)
			return decodeManifest(previous, path).name !== manifest.name
		}),
	)
	return renamed.some(Boolean)
}

// A declaration reaches every application because it can change a public address.
async function changesSince(
	{ project, executor, toolchain }: Checkout,
	deployed: string,
	applications: readonly Subject[],
	rustWorkers: readonly RustWorkerSource[],
): Promise<Changed> {
	const reachesEverything =
		executor === 'single' ||
		(await hasChangesIn(
			deployed,
			[...ROOT_FILES, atAnyDepth(NEXTNODE_FILE)],
			project,
		)) ||
		(await renamedApplication(applications, deployed, project))
	if (reachesEverything) return 'everything'
	const [listing, rustChanged] = await Promise.all([
		listWorkspace(project, toolchain.pnpmVersion, changedSince(deployed)),
		Promise.all(
			rustWorkers.map(async ({ packageName, inputPaths }) => {
				const pathspecs = inputPaths.includes(ROOT_DIRECTORY)
					? [ROOT_DIRECTORY]
					: inputPaths.map(literalPath)
				return (await hasChangesIn(deployed, pathspecs, project))
					? [packageName]
					: []
			}),
		),
	])
	return [
		...new Set([
			...listing.map(listed => listed.name),
			...rustChanged.flat(),
		]),
	]
}

async function sinceOf(
	deployed: string,
	{ checkout, checkedOut, rustWorkers }: Evidence,
	applications: readonly Subject[],
): Promise<Since> {
	const relation = await relationToHead(
		deployed,
		checkedOut,
		checkout.project,
	)
	if (relation !== 'older') return { relation }
	return {
		relation,
		changed: await changesSince(
			checkout,
			deployed,
			applications,
			rustWorkers,
		),
	}
}

type SinceDeployed = (deployed: string) => Promise<Since>

// One answer per deployed commit: the deployables of a repository mostly share theirs.
function oncePerCommit(
	evidence: Evidence,
	applications: readonly Subject[],
): SinceDeployed {
	const asked = new Map<string, Promise<Since>>()
	return deployed => {
		const answer =
			asked.get(deployed) ?? sinceOf(deployed, evidence, applications)
		asked.set(deployed, answer)
		return answer
	}
}

async function verdictOf(
	subject: Subject,
	evidence: Evidence,
	sinceDeployed: SinceDeployed,
): Promise<Verdict> {
	const { deployable } = subject
	switch (subject.declaration.kind) {
		case 'worker':
		case 'hetzner': {
			const deployed = await lastDeployedCommit(
				evidence.api,
				deployable.name,
			)
			return deployed
				? verdictFor(
						deployable,
						deployed,
						await sinceDeployed(deployed),
					)
				: NEVER_DEPLOYED
		}
		case 'package': {
			const published = publishedAs(subject)
			return publicationVerdict({
				version: published.version,
				registry: (await hasVersion(published))
					? 'has this version'
					: 'lacks this version',
			})
		}
		default:
			throw new Error('Unsupported deployable declaration')
	}
}

// Direct deployments use the deployed commit recorded on GitHub. Packages use the registry version.
export function planRows(
	subjects: readonly Subject[],
	evidence: Evidence,
): Promise<readonly PlanRow[]> {
	const applications = subjects.filter(
		subject => !publishesToNpm(subject.declaration.kind),
	)
	const sinceDeployed = oncePerCommit(
		evidence,
		applications.length > 1 ? applications : [],
	)
	return Promise.all(
		subjects.map(async subject => ({
			deployable: subject.deployable,
			verdict: await verdictOf(subject, evidence, sinceDeployed),
		})),
	)
}
