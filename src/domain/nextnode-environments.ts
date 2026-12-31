import {
	DEPLOY_ENVIRONMENTS,
	ENVIRONMENT_SPECS,
	PRODUCTION,
} from './environment.ts'

import type { WorkerEnvironmentConfig } from './declaration.ts'
import type { Decoder, Fields } from './decode.ts'
import type { DeployEnvironment } from './environment.ts'
import type { Refusal } from './refusal.ts'

export type Decoding = {
	readonly decode: Decoder
	readonly refuse: (message: string) => Refusal
}

export const HOSTNAME =
	/^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/
export const ENVIRONMENT_NAME = /^[A-Z][A-Z0-9_]*$/
const BINDING = /^[A-Z](?:[A-Z0-9_]*[A-Z0-9])?$/

// A path of the file stays inside the directory the file lives in: the build reads what
// it names, so a path that climbs out would reach another package's files.
export function inside(
	path: string,
	key: string,
	refuse: Decoding['refuse'],
): string {
	const leaves =
		path === '' ||
		path.startsWith('/') ||
		path.includes('\\') ||
		path.split('/').includes('..')
	if (leaves)
		throw refuse(`${key} must be a path inside the file's directory`)
	return path
}

export function decodeBinding(
	entry: Fields,
	{ decode, refuse }: Decoding,
): string {
	const binding = decode.string(entry, 'binding')
	if (!BINDING.test(binding)) {
		throw refuse(
			`the binding ${binding} must be written in capitals, digits and underscores, and end with a capital or a digit`,
		)
	}
	return binding
}

export function decodeVariables(
	fields: Fields,
	{ decode }: Decoding,
): Readonly<Record<string, string>> {
	return decode.stringRecord(fields.vars ?? {}, 'vars')
}

export function environmentNames(
	fields: Fields,
	key: string,
	label: string,
	{ decode, refuse }: Decoding,
): readonly string[] {
	const names = decode.strings(fields, key, label)
	if (names.some(name => !ENVIRONMENT_NAME.test(name)))
		throw refuse(`${label} must list uppercase environment variable names`)
	return names
}

export function decodeEnvironmentTables(
	fields: Fields,
	{ decode }: Decoding,
): Fields | undefined {
	const environments = decode.optionalRecord(fields, 'environments')
	if (!environments) return undefined
	decode.onlyKeys(environments, DEPLOY_ENVIRONMENTS, 'environments')
	return environments
}

export function decodeOptionalHostname(
	table: Fields,
	environment: DeployEnvironment,
	{ decode, refuse }: Decoding,
): string | undefined {
	if (!('domain' in table)) return undefined
	const domain = decode.string(table, 'domain')
	if (!HOSTNAME.test(domain)) {
		throw refuse(
			`environments.${environment}.domain must be a hostname in lowercase`,
		)
	}
	return domain
}

export function decodeWww(
	table: Fields,
	environment: DeployEnvironment,
	{ decode, refuse }: Decoding,
): boolean {
	if (!('www' in table)) return true
	if (decode.boolean(table, 'www'))
		throw refuse(
			`environments.${environment}.www only accepts false; omit it for the default`,
		)
	return false
}

export function decodeApproval(
	table: Fields,
	environment: DeployEnvironment,
	{ decode, refuse }: Decoding,
): boolean {
	const spec = ENVIRONMENT_SPECS[environment]
	if (!('approval' in table)) return spec.defaultApproval
	if (!spec.allowsApprovalOptOut) {
		throw refuse(
			`environments.${environment} does not take approval: only environments.${PRODUCTION} accepts approval`,
		)
	}
	return decode.boolean(table, 'approval')
}

type WorkerShared = {
	readonly rootVariables: Readonly<Record<string, string>>
	readonly secrets: readonly string[]
}

function decodeWorkerEnvironmentEntry(
	table: Fields,
	environment: DeployEnvironment,
	{ rootVariables, secrets }: WorkerShared,
	decoding: Decoding,
): WorkerEnvironmentConfig {
	const { decode, refuse } = decoding
	const allowedKeys = ENVIRONMENT_SPECS[environment].allowsApprovalOptOut
		? ['domain', 'www', 'vars', 'approval']
		: ['domain', 'www', 'vars']
	decode.onlyKeys(table, allowedKeys, `environments.${environment}`)
	const domain = decodeOptionalHostname(table, environment, decoding)
	const envVars = decode.stringRecord(
		table.vars ?? {},
		`environments.${environment}.vars`,
	)
	const shadowed = secrets.find(name => Object.hasOwn(envVars, name))
	if (shadowed) {
		throw refuse(
			`${shadowed} is declared in both [environments.${environment}.vars] and [secrets]`,
		)
	}
	return {
		domain,
		www: decodeWww(table, environment, decoding),
		variables: { ...rootVariables, ...envVars },
		approval: decodeApproval(table, environment, decoding),
	}
}

function refuseDuplicateDomains(
	resolved: Readonly<
		Partial<Record<DeployEnvironment, WorkerEnvironmentConfig>>
	>,
	refuse: Decoding['refuse'],
): void {
	const seen = new Set<string>()
	for (const environment of DEPLOY_ENVIRONMENTS) {
		const domain = resolved[environment]?.domain
		if (!domain) continue
		if (seen.has(domain)) {
			throw refuse(
				`domain ${domain} is declared in more than one environment`,
			)
		}
		seen.add(domain)
	}
}

export function decodeWorkerEnvironments(
	fields: Fields,
	rootVariables: Readonly<Record<string, string>>,
	secrets: readonly string[],
	decoding: Decoding,
): Readonly<Partial<Record<DeployEnvironment, WorkerEnvironmentConfig>>> {
	const tables = decodeEnvironmentTables(fields, decoding)
	const resolved: Partial<
		Record<DeployEnvironment, WorkerEnvironmentConfig>
	> = {}
	for (const environment of DEPLOY_ENVIRONMENTS) {
		const table = tables
			? decoding.decode.optionalRecord(tables, environment)
			: undefined
		if (table) {
			resolved[environment] = decodeWorkerEnvironmentEntry(
				table,
				environment,
				{ rootVariables, secrets },
				decoding,
			)
			continue
		}
		if (environment === PRODUCTION) {
			resolved[PRODUCTION] = {
				domain: undefined,
				www: true,
				variables: rootVariables,
				approval: ENVIRONMENT_SPECS[PRODUCTION].defaultApproval,
			}
		}
	}
	refuseDuplicateDomains(resolved, decoding.refuse)
	return resolved
}
