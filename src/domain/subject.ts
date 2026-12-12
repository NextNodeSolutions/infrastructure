import { declarationFile, deployableFor } from './deployable.ts'
import { PRODUCTION } from './environment.ts'
import { decodeManifest, manifestFile } from './manifest.ts'
import {
	decodeNextnodeToml,
	enabledEnvironments,
	resolveDeclaration,
} from './nextnode-toml.ts'
import { refusal } from './refusal.ts'
import { NO_RESOURCES, resourcePlan } from './resources.ts'

import type { Declaration, HetznerDeclaration } from './declaration.ts'
import type { Deployable, Placement } from './deployable.ts'
import type { DeployEnvironment } from './environment.ts'
import type { Manifest } from './manifest.ts'
import type { ResourcePlan } from './resources.ts'

export type Subject = {
	readonly deployable: Deployable
	readonly declaration: Declaration
	readonly manifest: Manifest
	readonly resources: ResourcePlan
}

export type HetznerSubject = Subject & {
	readonly declaration: HetznerDeclaration
}

export type Sources = {
	readonly toml: unknown
	readonly manifest: unknown
}

export type PublishedAs = {
	readonly name: string
	readonly version: string
}

function buildSubject(
	placement: Placement,
	manifest: Manifest,
	declaration: Declaration,
	environment: DeployEnvironment | undefined,
): Subject {
	const isGated =
		declaration.kind === 'worker' || declaration.kind === 'hetzner'
			? declaration.approval
			: false
	const deployable = deployableFor(
		placement,
		declaration.kind,
		environment,
		isGated,
	)
	return {
		deployable,
		declaration,
		manifest,
		resources: resourcesOf(deployable, declaration),
	}
}

// Expands one nextnode.toml into one concrete target per enabled environment (or one
// package target), decoded the same way from a checkout or from GitHub's API.
export function subjectsOf(
	repository: string,
	directory: string,
	sources: Sources,
): readonly Subject[] {
	const manifest = decodeManifest(sources.manifest, manifestFile(directory))
	const placement = { repository, directory, package: manifest.name ?? '' }
	const fileDeclaration = decodeNextnodeToml(
		sources.toml,
		declarationFile(directory),
	)
	if (fileDeclaration.kind === 'package') {
		return [buildSubject(placement, manifest, fileDeclaration, undefined)]
	}
	return enabledEnvironments(fileDeclaration).map(environment => {
		const resolved = resolveDeclaration(fileDeclaration, environment)
		if (!resolved) {
			throw new Error(
				`${declarationFile(directory)}: environment ${environment} could not be resolved`,
			)
		}
		return buildSubject(placement, manifest, resolved, environment)
	})
}

// Resolves one nextnode.toml for one specific environment (or undefined for packages).
// Refuses when the commit does not declare that environment.
export function subjectFor(
	repository: string,
	directory: string,
	sources: Sources,
	environment: DeployEnvironment | undefined,
): Subject {
	const manifest = decodeManifest(sources.manifest, manifestFile(directory))
	const placement = { repository, directory, package: manifest.name ?? '' }
	const file = declarationFile(directory)
	const fileDeclaration = decodeNextnodeToml(sources.toml, file)
	if (fileDeclaration.kind === 'package') {
		if (environment) {
			throw new Error(
				`${file}: packages do not deploy to environment ${environment}`,
			)
		}
		return buildSubject(placement, manifest, fileDeclaration, undefined)
	}
	const targetEnvironment = environment ?? PRODUCTION
	const resolved = resolveDeclaration(fileDeclaration, targetEnvironment)
	if (!resolved) {
		throw new Error(
			`${file} does not enable environment ${targetEnvironment}`,
		)
	}
	return buildSubject(placement, manifest, resolved, targetEnvironment)
}

// Convenience helper for single-environment callers and tests targeting production.
export function subjectOf(
	repository: string,
	directory: string,
	sources: Sources,
): Subject {
	const subjects = subjectsOf(repository, directory, sources)
	const production = subjects.find(
		subject =>
			!subject.deployable.environment ||
			subject.deployable.environment === PRODUCTION,
	)
	if (!production) {
		throw new Error(`${declarationFile(directory)} declares no deployable`)
	}
	return production
}

function resourcesOf(
	deployable: Deployable,
	declaration: Declaration,
): ResourcePlan {
	switch (declaration.kind) {
		case 'worker':
		case 'hetzner':
			return resourcePlan(deployable, declaration)
		case 'package':
			return NO_RESOURCES
		default:
			throw new Error('Unsupported deployable declaration')
	}
}

export function publishedAs(subject: Subject): PublishedAs {
	const file = manifestFile(subject.deployable.directory)
	const { name, version } = subject.manifest
	if (!name || !version) {
		throw refusal(
			file,
			`a package that is published needs a name and a version`,
		)
	}
	return { name, version }
}
