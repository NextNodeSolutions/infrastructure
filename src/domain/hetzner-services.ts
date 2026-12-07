import { inside } from './nextnode-worker.ts'

import type { HetznerService } from './declaration.ts'
import type { Fields } from './decode.ts'
import type { Decoding } from './nextnode-worker.ts'

const LABEL = /^[a-z0-9](?:[a-z0-9-]{0,29}[a-z0-9])?$/
export const ENVIRONMENT_NAME = /^[A-Z][A-Z0-9_]*$/
const MAX_HOSTNAME_LENGTH = 253
const MAX_PORT = 65535
const HEALTH_PATH = /^\/(?!\/)[^\s\\#]*$/
const SERVICE_KEYS = [
	'context',
	'dockerfile',
	'port',
	'subdomain',
	'expose',
	'health',
	'depends_on',
	'secrets',
	'generated_secrets',
	'needs',
]
const RESERVED_SERVICES = new Set(['postgres', 'caddy'])

export function validLabel(label: string): boolean {
	return LABEL.test(label)
}

export function serviceHealth(
	path: string,
	key: string,
	{ refuse }: Decoding,
): string {
	if (!HEALTH_PATH.test(path))
		throw refuse(
			`${key} must start with / and contain no spaces or fragment`,
		)
	return path
}

export function subdomainOf(
	subdomain: string,
	hostname: string,
	{ refuse }: Decoding,
): string {
	const qualified = `${subdomain}.${hostname}`
	if (
		qualified.length > MAX_HOSTNAME_LENGTH ||
		!subdomain.split('.').every(validLabel)
	) {
		throw refuse(
			`subdomain ${subdomain} must contain lowercase DNS labels and produce a valid hostname`,
		)
	}
	return qualified
}

export function unique(
	names: readonly string[],
	label: string,
	{ refuse }: Decoding,
): void {
	if (new Set(names).size !== names.length)
		throw refuse(`${label} must contain unique values`)
}

function environmentNames(
	fields: Fields,
	key: string,
	decoding: Decoding,
): readonly string[] {
	const names = decoding.decode.strings(fields, key)
	if (names.some(name => !ENVIRONMENT_NAME.test(name)))
		throw decoding.refuse(
			`${key} must list uppercase environment variable names`,
		)
	return names
}

type ServiceDefaults = {
	readonly hostname: string
	readonly health: string
	readonly hasR2: boolean
	readonly hasPostgres: boolean
}

function routeOf(
	fields: Fields,
	hostname: string,
	decoding: Decoding,
): HetznerService['route'] {
	const { decode, refuse } = decoding
	const expose = 'expose' in fields ? fields.expose : true
	if (typeof expose !== 'boolean')
		throw refuse('hetzner service expose must be a boolean')
	if (!expose) {
		if ('subdomain' in fields)
			throw refuse('hetzner service subdomain requires expose = true')
		return undefined
	}
	return {
		hostname:
			'subdomain' in fields
				? subdomainOf(
						decode.string(fields, 'subdomain'),
						hostname,
						decoding,
					)
				: hostname,
	}
}

function serviceNeeds(
	fields: Fields,
	key: string,
	defaults: ServiceDefaults,
	decoding: Decoding,
): Pick<HetznerService, 'needsR2' | 'needsPostgres'> {
	const needs = decoding.decode.strings(fields, 'needs')
	unique(needs, `${key}.needs`, decoding)
	const needsR2 = needs.includes('r2')
	const needsPostgres = needs.includes('postgres')
	if (needsR2 && !defaults.hasR2) {
		throw decoding.refuse(`${key}.needs requires r2_buckets for r2 access`)
	}
	if (needsPostgres && !defaults.hasPostgres) {
		throw decoding.refuse(
			`${key}.needs requires hetzner.postgres for postgres access`,
		)
	}
	if (needs.some(need => need !== 'r2' && need !== 'postgres')) {
		throw decoding.refuse(`${key}.needs can list r2 and postgres`)
	}
	return { needsR2, needsPostgres }
}

function portOf(
	fields: Fields,
	key: string,
	{ decode, refuse }: Decoding,
): number {
	const port = decode.number(fields, 'port')
	if (!Number.isInteger(port) || port < 1 || port > MAX_PORT)
		throw refuse(`${key}.port must be an integer between 1 and ${MAX_PORT}`)
	return port
}

function serviceOf(
	name: string,
	fields: Fields,
	defaults: ServiceDefaults,
	decoding: Decoding,
): HetznerService {
	const { decode, refuse } = decoding
	const key = `hetzner.services.${name}`
	if (!validLabel(name) || RESERVED_SERVICES.has(name))
		throw refuse(
			`${key} must use a lowercase service name other than ${[...RESERVED_SERVICES].join(' or ')}`,
		)
	decode.onlyKeys(fields, SERVICE_KEYS, key)
	const port = portOf(fields, key, decoding)
	const context = inside(
		decode.optionalString(fields, 'context') ?? '.',
		`${key}.context`,
		refuse,
	)
	const dockerfile = inside(
		decode.optionalString(fields, 'dockerfile') ?? `${context}/Dockerfile`,
		`${key}.dockerfile`,
		refuse,
	)
	const healthPath = serviceHealth(
		decode.optionalString(fields, 'health') ?? defaults.health,
		`${key}.health`,
		decoding,
	)
	const secrets = environmentNames(fields, 'secrets', decoding)
	const generatedSecrets = environmentNames(
		fields,
		'generated_secrets',
		decoding,
	)
	return {
		name,
		context,
		dockerfile,
		port,
		healthPath,
		route: routeOf(fields, defaults.hostname, decoding),
		dependsOn: decode.strings(fields, 'depends_on'),
		secrets,
		generatedSecrets,
		...serviceNeeds(fields, key, defaults, decoding),
	}
}

function inDependencyOrder(
	services: readonly HetznerService[],
	decoding: Decoding,
): readonly HetznerService[] {
	const ordered: HetznerService[] = []
	const resolved = new Set<string>()
	while (ordered.length < services.length) {
		const next = services.find(
			service =>
				!resolved.has(service.name) &&
				service.dependsOn.every(name => resolved.has(name)),
		)
		if (!next)
			throw decoding.refuse(
				'hetzner.services contains a depends_on cycle',
			)
		ordered.push(next)
		resolved.add(next.name)
	}
	return ordered
}

export function servicesOf(
	hetzner: Fields,
	defaults: ServiceDefaults,
	decoding: Decoding,
): readonly HetznerService[] {
	const { decode, refuse } = decoding
	const { postgres: _postgres, ...serviceFields } = hetzner
	const entries = decode.optionalRecord(serviceFields, 'services')
	const services = entries
		? Object.entries(entries).map(([name, config]) =>
				serviceOf(
					name,
					decode.record(config, `hetzner.services.${name}`),
					defaults,
					decoding,
				),
			)
		: [serviceOf('app', serviceFields, defaults, decoding)]
	if (entries) decode.onlyKeys(serviceFields, ['services'], 'hetzner')
	const known = new Set(services.map(service => service.name))
	services.forEach(service => {
		unique(
			service.dependsOn,
			`hetzner.services.${service.name}.depends_on`,
			decoding,
		)
		if (service.dependsOn.some(name => !known.has(name)))
			throw refuse(
				`hetzner.services.${service.name}.depends_on must list declared services`,
			)
	})
	return inDependencyOrder(services, decoding)
}
