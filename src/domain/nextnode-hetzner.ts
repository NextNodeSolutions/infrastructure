import {
	ENVIRONMENT_NAME,
	serviceHealth,
	servicesOf,
	subdomainOf,
	unique,
	validLabel,
} from './hetzner-services.ts'
import {
	decodeBinding,
	decodeDomain,
	decodeVariables,
} from './nextnode-worker.ts'

import type {
	HetznerBucket,
	HetznerDeclaration,
	HetznerPostgres,
	HetznerService,
} from './declaration.ts'
import type { Fields } from './decode.ts'
import type { Decoding } from './nextnode-worker.ts'

export const HETZNER_KEY = 'hetzner'
const POSTGRES_VERSION = 18
const HETZNER_KEYS = [
	HETZNER_KEY,
	'deploy',
	'environments',
	'r2_buckets',
	'vars',
]

function bucketOf(
	entry: Fields,
	hostname: string,
	decoding: Decoding,
): HetznerBucket {
	const { decode } = decoding
	decode.onlyKeys(
		entry,
		['binding', 'public_subdomain'],
		'an entry of r2_buckets',
	)
	return {
		binding: decodeBinding(entry, decoding),
		hostname:
			'public_subdomain' in entry
				? subdomainOf(
						decode.string(entry, 'public_subdomain'),
						hostname,
						decoding,
					)
				: undefined,
	}
}

function checkRoutes(
	services: readonly HetznerService[],
	buckets: readonly HetznerBucket[],
	hostname: string,
	decoding: Decoding,
): void {
	const routes = services.flatMap(service =>
		service.route ? [service.route.hostname] : [],
	)
	if (!routes.includes(hostname))
		throw decoding.refuse(
			'one exposed Hetzner service must serve environments.production.domain',
		)
	unique(
		[
			...routes,
			...buckets.flatMap(bucket =>
				bucket.hostname ? [bucket.hostname] : [],
			),
		],
		'Hetzner hostnames',
		decoding,
	)
}

function checkEnvironment(
	variables: Readonly<Record<string, string>>,
	services: readonly HetznerService[],
	decoding: Decoding,
): void {
	Object.entries(variables).forEach(([name, setting]) => {
		if (!ENVIRONMENT_NAME.test(name) || setting.includes('\0'))
			throw decoding.refuse(
				`vars.${name} must be an uppercase environment variable with no NUL bytes`,
			)
	})
	services.forEach(service => {
		const names = [
			...Object.keys(variables),
			...service.secrets,
			...service.generatedSecrets,
		]
		unique(names, `runtime environment of ${service.name}`, decoding)
		if (service.needsR2 && names.some(name => name.startsWith('R2_')))
			throw decoding.refuse(
				`the platform sets R2_* for ${service.name} because it needs R2`,
			)
		if (service.needsPostgres && names.includes('DATABASE_URL'))
			throw decoding.refuse(
				`the platform sets DATABASE_URL for ${service.name} because it needs Postgres`,
			)
	})
}

function postgresOf(
	postgres: Fields | undefined,
	{ decode, refuse }: Decoding,
): HetznerPostgres | undefined {
	if (!postgres) return undefined
	decode.onlyKeys(postgres, ['version', 'backups'], 'hetzner.postgres')
	const version = 'version' in postgres ? postgres.version : POSTGRES_VERSION
	if (version !== POSTGRES_VERSION)
		throw refuse(`hetzner.postgres.version must be ${POSTGRES_VERSION}`)
	const backups = 'backups' in postgres ? postgres.backups : true
	if (typeof backups !== 'boolean')
		throw refuse('hetzner.postgres.backups must be a boolean')
	return { backups }
}

function placementOf(
	fields: Fields,
	decoding: Decoding,
): {
	readonly vps: string
	readonly hostname: string
	readonly health: string
} {
	const { decode, refuse } = decoding
	const deploy = decode.record(fields.deploy, 'deploy')
	decode.onlyKeys(deploy, ['vps', 'health'], 'deploy')
	const vps = decode.string(deploy, 'vps')
	if (!validLabel(vps))
		throw refuse(
			'deploy.vps must be a lowercase VPS assignment ID of at most 31 characters',
		)
	const hostname = decodeDomain(fields, decoding)
	if (!hostname)
		throw refuse(
			'set environments.production.domain to the public hostname',
		)
	const health = serviceHealth(
		decode.optionalString(deploy, 'health') ?? '/',
		'deploy.health',
		decoding,
	)
	return { vps, hostname, health }
}

export function decodeHetzner(
	fields: Fields,
	hetzner: Fields,
	decoding: Decoding,
): HetznerDeclaration {
	const { decode } = decoding
	decode.onlyKeys(fields, HETZNER_KEYS, 'a Hetzner declaration')
	const { vps, hostname, health } = placementOf(fields, decoding)
	const buckets = decode
		.records(fields, 'r2_buckets')
		.map(entry => bucketOf(entry, hostname, decoding))
	unique(
		buckets.map(bucket => bucket.binding),
		'r2_buckets bindings',
		decoding,
	)
	const { postgres: _postgres, ...serviceFields } = hetzner
	const postgres = postgresOf(
		decode.optionalRecord(hetzner, 'postgres'),
		decoding,
	)
	const services = servicesOf(
		serviceFields,
		{
			hostname,
			health,
			hasR2: buckets.length > 0,
			hasPostgres: Boolean(postgres),
		},
		decoding,
	)
	checkRoutes(services, buckets, hostname, decoding)
	const variables = decodeVariables(fields, decoding)
	checkEnvironment(variables, services, decoding)
	return {
		kind: 'hetzner',
		vps,
		hostname,
		services,
		postgres,
		buckets,
		variables,
	}
}
