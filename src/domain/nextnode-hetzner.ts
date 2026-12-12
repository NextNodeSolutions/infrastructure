import { DEPLOY_ENVIRONMENTS, PRODUCTION } from './environment.ts'
import { serviceHealth, unique } from './hetzner-services.ts'
import {
	decodeEnvironmentTables,
	decodeVariables,
} from './nextnode-environments.ts'
import {
	decodeHetznerEnvironment,
	decodeVpsId,
} from './nextnode-hetzner-env.ts'

import type {
	HetznerDeclaration,
	HetznerEnvironmentConfig,
	HetznerFileDeclaration,
	HetznerPostgres,
} from './declaration.ts'
import type { Fields } from './decode.ts'
import type { DeployEnvironment } from './environment.ts'
import type { Decoding } from './nextnode-environments.ts'
import type { SharedHetzner } from './nextnode-hetzner-env.ts'

export const HETZNER_KEY = 'hetzner'
const POSTGRES_VERSION = 18
const HETZNER_KEYS = [
	HETZNER_KEY,
	'deploy',
	'environments',
	'r2_buckets',
	'vars',
]

type DeployDefaults = {
	readonly defaultVps: string | undefined
	readonly health: string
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

function deployDefaultsOf(fields: Fields, decoding: Decoding): DeployDefaults {
	const deploy = decoding.decode.optionalRecord(fields, 'deploy')
	if (!deploy) return { defaultVps: undefined, health: '/' }
	decoding.decode.onlyKeys(deploy, ['vps', 'health'], 'deploy')
	const rawVps = decoding.decode.optionalString(deploy, 'vps')
	return {
		defaultVps: rawVps
			? decodeVpsId(rawVps, 'deploy.vps', decoding)
			: undefined,
		health: serviceHealth(
			decoding.decode.optionalString(deploy, 'health') ?? '/',
			'deploy.health',
			decoding,
		),
	}
}

export function decodeHetzner(
	fields: Fields,
	hetzner: Fields,
	decoding: Decoding,
): HetznerFileDeclaration {
	const { decode, refuse } = decoding
	decode.onlyKeys(fields, HETZNER_KEYS, 'a Hetzner declaration')
	const tables = decodeEnvironmentTables(fields, decoding)
	if (!tables || !decode.optionalRecord(tables, PRODUCTION))
		throw refuse(
			`set environments.${PRODUCTION}.domain to the public hostname`,
		)
	const { postgres: _postgres, ...serviceFields } = hetzner
	const postgres = postgresOf(
		decode.optionalRecord(hetzner, 'postgres'),
		decoding,
	)
	const shared: SharedHetzner = {
		...deployDefaultsOf(fields, decoding),
		rawBuckets: decode.records(fields, 'r2_buckets'),
		serviceFields,
		postgres,
		rootVariables: decodeVariables(fields, decoding),
	}
	const environments: Partial<
		Record<DeployEnvironment, HetznerEnvironmentConfig>
	> = {}
	const allHostnames: string[] = []
	for (const environment of DEPLOY_ENVIRONMENTS) {
		const table = decode.optionalRecord(tables, environment)
		if (!table) continue
		const entry = decodeHetznerEnvironment(
			table,
			environment,
			shared,
			decoding,
		)
		environments[environment] = entry.config
		allHostnames.push(...entry.hostnames)
	}
	unique(allHostnames, 'Hetzner hostnames across environments', decoding)
	return { kind: 'hetzner', postgres, environments }
}

export function resolveHetzner(
	file: HetznerFileDeclaration,
	environment: DeployEnvironment,
): HetznerDeclaration | undefined {
	const target = file.environments[environment]
	if (!target) return undefined
	return { kind: 'hetzner', postgres: file.postgres, ...target }
}
