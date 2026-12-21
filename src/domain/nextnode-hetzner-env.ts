import { ENVIRONMENT_SPECS } from './environment.ts'
import {
	servicesOf,
	subdomainOf,
	unique,
	validLabel,
} from './hetzner-services.ts'
import {
	decodeApproval,
	decodeBinding,
	decodeOptionalHostname,
	decodeWww,
	ENVIRONMENT_NAME,
} from './nextnode-environments.ts'

import type {
	HetznerBucket,
	HetznerEnvironmentConfig,
	HetznerPostgres,
	HetznerService,
} from './declaration.ts'
import type { Fields } from './decode.ts'
import type { DeployEnvironment } from './environment.ts'
import type { Decoding } from './nextnode-environments.ts'

export type SharedHetzner = {
	readonly defaultVps: string | undefined
	readonly health: string
	readonly rawBuckets: readonly Fields[]
	readonly serviceFields: Fields
	readonly postgres: HetznerPostgres | undefined
	readonly rootVariables: Readonly<Record<string, string>>
}

export function decodeVpsId(
	vps: string,
	key: string,
	{ refuse }: Decoding,
): string {
	if (!validLabel(vps))
		throw refuse(
			`${key} must be a lowercase VPS assignment ID of at most 31 characters`,
		)
	return vps
}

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
	const publicSubdomain =
		'public_subdomain' in entry
			? subdomainOf(
					decode.string(entry, 'public_subdomain'),
					hostname,
					decoding,
				)
			: undefined
	return {
		binding: decodeBinding(entry, decoding),
		hostname: publicSubdomain,
	}
}

function checkRoutes(
	services: readonly HetznerService[],
	buckets: readonly HetznerBucket[],
	target: {
		readonly hostname: string
		readonly environment: DeployEnvironment
	},
	decoding: Decoding,
): readonly string[] {
	const routes = services.flatMap(service =>
		service.route ? [service.route.hostname] : [],
	)
	if (!routes.includes(target.hostname))
		throw decoding.refuse(
			`one exposed Hetzner service must serve environments.${target.environment}.domain`,
		)
	const hostnames = [
		...routes,
		...buckets.flatMap(bucket =>
			bucket.hostname ? [bucket.hostname] : [],
		),
	]
	unique(hostnames, 'Hetzner hostnames', decoding)
	return hostnames
}

function checkEnvironment(
	variables: Readonly<Record<string, string>>,
	services: readonly HetznerService[],
	decoding: Decoding,
): void {
	for (const [name, setting] of Object.entries(variables)) {
		if (!ENVIRONMENT_NAME.test(name) || setting.includes('\0'))
			throw decoding.refuse(
				`vars.${name} must be an uppercase environment variable with no NUL bytes`,
			)
	}
	for (const service of services) {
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
	}
}

function decodeEnvPlacement(
	table: Fields,
	environment: DeployEnvironment,
	defaultVps: string | undefined,
	decoding: Decoding,
): Pick<HetznerEnvironmentConfig, 'hostname' | 'vps' | 'www'> {
	const { decode, refuse } = decoding
	const allowedKeys = ENVIRONMENT_SPECS[environment].allowsApprovalOptOut
		? ['domain', 'www', 'vps', 'vars', 'approval']
		: ['domain', 'www', 'vps', 'vars']
	decode.onlyKeys(table, allowedKeys, `environments.${environment}`)
	const hostname = decodeOptionalHostname(table, environment, decoding)
	if (!hostname)
		throw refuse(
			`set environments.${environment}.domain to the public hostname`,
		)
	const envVps = decode.optionalString(table, 'vps')
	const vps = envVps
		? decodeVpsId(envVps, `environments.${environment}.vps`, decoding)
		: defaultVps
	if (!vps)
		throw refuse(
			`set deploy.vps or environments.${environment}.vps to the VPS assignment ID`,
		)
	return {
		hostname,
		vps,
		...decodeWww(table, `environments.${environment}`, decoding),
	}
}

function decodeEnvBuckets(
	rawBuckets: readonly Fields[],
	hostname: string,
	decoding: Decoding,
): readonly HetznerBucket[] {
	const buckets = rawBuckets.map(entry => bucketOf(entry, hostname, decoding))
	unique(
		buckets.map(b => b.binding),
		'r2_buckets bindings',
		decoding,
	)
	return buckets
}

export function decodeHetznerEnvironment(
	table: Fields,
	environment: DeployEnvironment,
	shared: SharedHetzner,
	decoding: Decoding,
): {
	readonly config: HetznerEnvironmentConfig
	readonly hostnames: readonly string[]
} {
	const placement = decodeEnvPlacement(
		table,
		environment,
		shared.defaultVps,
		decoding,
	)
	const { hostname } = placement
	const buckets = decodeEnvBuckets(shared.rawBuckets, hostname, decoding)
	const services = servicesOf(
		shared.serviceFields,
		{
			hostname,
			health: shared.health,
			hasR2: buckets.length > 0,
			hasPostgres: Boolean(shared.postgres),
		},
		decoding,
	)
	const hostnames = checkRoutes(
		services,
		buckets,
		{ hostname, environment },
		decoding,
	)
	const variables = {
		...shared.rootVariables,
		...decoding.decode.stringRecord(
			table.vars ?? {},
			`environments.${environment}.vars`,
		),
	}
	checkEnvironment(variables, services, decoding)
	const approval = decodeApproval(table, environment, decoding)
	return {
		config: { ...placement, services, buckets, variables, approval },
		hostnames,
	}
}
