import {
	decodeBinding,
	decodeVariables,
	decodeWorkerEnvironments,
	environmentNames,
	inside,
} from './nextnode-environments.ts'

import type {
	Assets,
	Bucket,
	Cache,
	Database,
	WorkerDeclaration,
	WorkerFileDeclaration,
} from './declaration.ts'
import type { Fields } from './decode.ts'
import type { DeployEnvironment } from './environment.ts'
import type { Decoding } from './nextnode-environments.ts'

// Wrangler's own keys, with Wrangler's meaning, so the file is also the Worker's local
// configuration. A key that names the Worker, the account or a resource is absent: the
// platform derives those from the repository, so no file can reach another project's.
export const WORKER_KEYS = [
	'main',
	'compatibility_date',
	'compatibility_flags',
	'assets',
	'cache',
	'triggers',
	'vars',
	'secrets',
	'd1_databases',
	'r2_buckets',
	'environments',
	'deploy',
] as const
const ASSET_OPTIONS = [
	'binding',
	'not_found_handling',
	'html_handling',
] as const
const DEFAULT_HEALTH_PATH = '/'
const COMPATIBILITY_DATE = /^\d{4}-\d{2}-\d{2}$/
const MAX_CRONS = 5
const CRON_ITEM = String.raw`(?:\*|\d+(?:-\d+)?)(?:/[1-9]\d*)?`
const CRON_FIELD = `${CRON_ITEM}(?:,${CRON_ITEM})*`
const CRON_EXPRESSION = new RegExp(`^${CRON_FIELD}(?: ${CRON_FIELD}){4}$`)

type WorkerCore = {
	readonly main: string | undefined
	readonly assets: Assets | undefined
	readonly compatibilityDate: string
	readonly cache: Cache | undefined
}

function decodeWorkerCore(fields: Fields, decoding: Decoding): WorkerCore {
	const { decode, refuse } = decoding
	const main = optionalPath(fields, 'main', decoding)
	const assets = decodeAssets(fields, decoding)
	if (!main && !assets) {
		throw refuse(
			'the file declares nothing to deploy: add main, [assets] or [package]',
		)
	}
	const compatibilityDate = decode.string(fields, 'compatibility_date')
	if (!COMPATIBILITY_DATE.test(compatibilityDate))
		throw refuse('compatibility_date must be a date written YYYY-MM-DD')
	const cache = decodeCache(fields, decoding)
	if (!main && cache) {
		throw refuse(
			'a Worker of static assets has no code for [cache] to stand in front of: add main or remove [cache]',
		)
	}
	return { main, assets, compatibilityDate, cache }
}

export function decodeWorker(
	fields: Fields,
	decoding: Decoding,
): WorkerFileDeclaration {
	const { decode, refuse } = decoding
	const { main, assets, compatibilityDate, cache } = decodeWorkerCore(
		fields,
		decoding,
	)
	const databases = decode
		.records(fields, 'd1_databases')
		.map(entry => decodeDatabase(entry, decoding))
	const buckets = decode
		.records(fields, 'r2_buckets')
		.map(entry => decodeBucket(entry, decoding))
	const variables = decodeVariables(fields, decoding)
	const secrets = decodeSecrets(fields, variables, decoding)
	refuseUnusableBindings(
		main,
		[...[...databases, ...buckets].map(store => store.binding), ...secrets],
		assets?.options.binding,
		refuse,
	)
	return {
		kind: 'worker',
		main,
		compatibilityDate,
		compatibilityFlags: decode.strings(fields, 'compatibility_flags'),
		assets,
		cache,
		crons: decodeCrons(fields, main, decoding),
		variables,
		secrets,
		databases,
		buckets,
		environments: decodeWorkerEnvironments(
			fields,
			variables,
			secrets,
			decoding,
		),
		healthPath: decodeHealthPath(fields, decoding),
	}
}

export function resolveWorker(
	file: WorkerFileDeclaration,
	environment: DeployEnvironment,
): WorkerDeclaration | undefined {
	const target = file.environments[environment]
	if (!target) return undefined
	const { environments: _environments, ...shared } = file
	return {
		...shared,
		variables: target.variables,
		domain: target.domain,
		approval: target.approval,
	}
}

function refuseUnusableBindings(
	main: string | undefined,
	bindings: readonly string[],
	assetBinding: string | undefined,
	refuse: Decoding['refuse'],
): void {
	const named = assetBinding ? [...bindings, assetBinding] : bindings
	const repeated = named.find(
		(binding, index) => named.indexOf(binding) !== index,
	)
	if (repeated) throw refuse(`the binding ${repeated} is declared twice`)
	if (!main && bindings.length) {
		throw refuse(
			'a Worker of static assets has no code to bind a database, a bucket or a secret to: add main',
		)
	}
}

function optionalPath(
	fields: Fields,
	key: string,
	{ decode, refuse }: Decoding,
): string | undefined {
	if (!(key in fields)) return undefined
	return inside(decode.string(fields, key), key, refuse)
}

function decodeAssets(
	fields: Fields,
	{ decode, refuse }: Decoding,
): Assets | undefined {
	const assets = decode.optionalRecord(fields, 'assets')
	if (!assets) return undefined
	decode.onlyKeys(assets, ['directory', ...ASSET_OPTIONS], 'assets')
	const options = ASSET_OPTIONS.filter(option => option in assets).map(
		option => [option, decode.string(assets, option)] as const,
	)
	return {
		directory: inside(
			decode.string(assets, 'directory'),
			'assets.directory',
			refuse,
		),
		options: Object.fromEntries(options),
	}
}

function decodeCache(fields: Fields, { decode }: Decoding): Cache | undefined {
	const cache = decode.optionalRecord(fields, 'cache')
	if (!cache) return undefined
	decode.onlyKeys(cache, ['enabled'], 'cache')
	return { enabled: decode.boolean(cache, 'enabled') }
}

function decodeCrons(
	fields: Fields,
	main: string | undefined,
	{ decode, refuse }: Decoding,
): readonly string[] {
	const triggers = decode.optionalRecord(fields, 'triggers')
	if (!triggers) return []
	decode.onlyKeys(triggers, ['crons'], 'triggers')
	if (!main)
		throw refuse(
			'a Worker of static assets has no code for [triggers] to run: add main or remove [triggers]',
		)
	const crons = decode.strings(triggers, 'crons', 'triggers.crons')
	if (crons.length > MAX_CRONS)
		throw refuse(`triggers.crons accepts at most ${MAX_CRONS} schedules`)
	const normalized = crons.map(cron => cron.replaceAll(/[ \t]+/g, ' '))
	if (normalized.some(cron => !CRON_EXPRESSION.test(cron)))
		throw refuse(
			'triggers.crons must list single-line cron expressions with five numeric or wildcard fields',
		)
	if (new Set(normalized).size !== normalized.length)
		throw refuse('triggers.crons must not contain duplicate schedules')
	return normalized
}

function decodeDatabase(entry: Fields, decoding: Decoding): Database {
	decoding.decode.onlyKeys(
		entry,
		['binding', 'migrations_dir'],
		'an entry of d1_databases',
	)
	return {
		binding: decodeBinding(entry, decoding),
		migrationsDirectory: optionalPath(entry, 'migrations_dir', decoding),
	}
}

function decodeBucket(entry: Fields, decoding: Decoding): Bucket {
	decoding.decode.onlyKeys(entry, ['binding'], 'an entry of r2_buckets')
	return { binding: decodeBinding(entry, decoding) }
}

// Wrangler's own table, so local Wrangler commands know the names: a release reads the
// values from the repository's vault.
function decodeSecrets(
	fields: Fields,
	variables: Readonly<Record<string, string>>,
	decoding: Decoding,
): readonly string[] {
	const secrets = decoding.decode.optionalRecord(fields, 'secrets')
	if (!secrets) return []
	decoding.decode.onlyKeys(secrets, ['required'], 'secrets')
	const names = environmentNames(
		secrets,
		'required',
		'secrets.required',
		decoding,
	)
	const shadowed = names.find(name => Object.hasOwn(variables, name))
	if (shadowed)
		throw decoding.refuse(
			`${shadowed} is declared in both [vars] and [secrets]`,
		)
	return names
}

function decodeHealthPath(
	fields: Fields,
	{ decode, refuse }: Decoding,
): string {
	const deploy = decode.optionalRecord(fields, 'deploy')
	if (!deploy) return DEFAULT_HEALTH_PATH
	decode.onlyKeys(deploy, ['health'], 'deploy')
	const health =
		decode.optionalString(deploy, 'health') ?? DEFAULT_HEALTH_PATH
	if (!health.startsWith('/'))
		throw refuse('deploy.health must be a path that starts with /')
	return health
}
