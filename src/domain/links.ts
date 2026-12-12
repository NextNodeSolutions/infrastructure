import { declarationFile, unscoped } from './deployable.ts'
import { DEPLOY_ENVIRONMENTS, PRODUCTION } from './environment.ts'
import { refusal } from './refusal.ts'

import type { Declaration, HetznerDeclaration } from './declaration.ts'
import type { DeployEnvironment } from './environment.ts'
import type { Subject } from './subject.ts'

export type Links = Readonly<Record<string, string>>
export type LinksByEnvironment = Readonly<
	Partial<Record<DeployEnvironment, Links>>
>

function hostnameOf(declaration: Declaration): string | undefined {
	switch (declaration.kind) {
		case 'worker':
			return declaration.domain
		case 'hetzner':
			return declaration.hostname
		case 'package':
			return undefined
		default:
			throw new Error('Unsupported deployable declaration')
	}
}

const MIN_LINKED_APPLICATIONS = 2

// A workspace package named @project/strapi provides STRAPI_URL within the same
// environment, so dev never receives a production address.
export function linksOf(
	repository: readonly Subject[],
	environment: DeployEnvironment = PRODUCTION,
): Links {
	const applications = repository.filter(
		({ deployable, declaration }) =>
			declaration.kind !== 'package' &&
			deployable.environment === environment,
	)
	if (applications.length < MIN_LINKED_APPLICATIONS) return {}
	const links = new Map<string, string>()
	for (const { deployable, declaration } of applications) {
		const hostname = hostnameOf(declaration)
		if (!hostname) continue
		const stem = unscoped(deployable.package)
			.toUpperCase()
			.replaceAll('-', '_')
		const key = `${stem}_URL`
		const name = /^[A-Z]/.test(key) ? key : `APP_${key}`
		if (links.has(name))
			throw refusal(
				declarationFile(deployable.directory),
				`multiple applications produce ${name}; rename the workspace package`,
			)
		links.set(name, `https://${hostname}`)
	}
	return Object.fromEntries(links)
}

export function linksByEnvironment(
	repository: readonly Subject[],
): LinksByEnvironment {
	const grouped: Partial<Record<DeployEnvironment, Links>> = {}
	for (const environment of DEPLOY_ENVIRONMENTS) {
		const envLinks = linksOf(repository, environment)
		if (Object.keys(envLinks).length) grouped[environment] = envLinks
	}
	return grouped
}

function linkedVariables(
	subject: Subject,
	variables: Readonly<Record<string, string>>,
	bindings: readonly string[],
	links: Links,
): Readonly<Record<string, string>> {
	const declared = [...Object.keys(variables), ...bindings].find(name =>
		Object.hasOwn(links, name),
	)
	if (declared) {
		throw refusal(
			declarationFile(subject.deployable.directory),
			`the platform sets ${declared} to ${links[declared]}; rename the conflicting binding or remove the declaration of ${declared}`,
		)
	}
	return { ...variables, ...links }
}

function hetznerBindings(
	declaration: HetznerDeclaration,
	links: Links,
): readonly string[] {
	const r2 = Object.keys(links).filter(name => name.startsWith('R2_'))
	return declaration.services.flatMap(service =>
		service.secrets.concat(
			service.generatedSecrets,
			service.needsPostgres ? ['DATABASE_URL'] : [],
			service.needsR2 ? r2 : [],
		),
	)
}

// A deployable with runtime code gets the repository's public addresses, including its own.
export function linked(subject: Subject, links: Links): Subject {
	const { declaration } = subject
	if (
		declaration.kind === 'package' ||
		(declaration.kind === 'worker' && !declaration.main)
	)
		return subject
	const bindings =
		declaration.kind === 'worker'
			? [
					...declaration.secrets,
					...declaration.databases.map(database => database.binding),
					...declaration.buckets.map(bucket => bucket.binding),
					declaration.assets?.options.binding ?? '',
				]
			: hetznerBindings(declaration, links)
	return {
		...subject,
		declaration: {
			...declaration,
			variables: linkedVariables(
				subject,
				declaration.variables,
				bindings,
				links,
			),
		},
	}
}
