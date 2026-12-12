import { PRODUCTION } from './declaration.ts'

import type {
	Assets,
	Bucket,
	Cache,
	Database,
	WorkerDeclaration,
} from './declaration.ts'
import type { Decoder, Fields } from './decode.ts'
import type { Refusal } from './refusal.ts'

export type Decoding = {
	readonly decode: Decoder
	readonly refuse: (message: string) => Refusal
}

// Wrangler's own keys, with Wrangler's meaning, so the file is also the Worker's local
// configuration. A key that names the Worker, the account or a resource is absent: the
// platform derives those from the repository, so no file can reach another project's.
export const WORKER_KEYS = [
	'main',
	'compatibility_date',
	'compatibility_flags',
	'assets',
	'cache',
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

const HOSTNAME =
	/^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/
const COMPATIBILITY_DATE = /^\d{4}-\d{2}-\d{2}$/
export const ENVIRONMENT_NAME = /^[A-Z][A-Z0-9_]*$/
const BINDING = /^[A-Z](?:[A-Z0-9_]*[A-Z0-9])?$/

export function decodeWorker(
	fields: Fields,
	decoding: Decoding,
): WorkerDeclaration {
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
	const cache = decodeCache(fields, decoding)
	if (!main && cache) {
		throw refuse(
			'a Worker of static assets has no code for [cache] to stand in front of: add main or remove [cache]',
		)
	}
	return {
		kind: 'worker',
		main,
		compatibilityDate,
		compatibilityFlags: decode.strings(fields, 'compatibility_flags'),
		assets,
		cache,
		variables,
		secrets,
		databases,
		buckets,
		domain: decodeDomain(fields, decoding),
		healthPath: decodeHealthPath(fields, decoding),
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

export function decodeVariables(
	fields: Fields,
	{ decode }: Decoding,
): Readonly<Record<string, string>> {
	return decode.stringRecord(fields.vars ?? {}, 'vars')
}

export function decodeDomain(
	fields: Fields,
	{ decode, refuse }: Decoding,
): string | undefined {
	const environments = decode.optionalRecord(fields, 'environments')
	if (!environments) return undefined
	decode.onlyKeys(environments, [PRODUCTION], 'environments')
	const production = decode.optionalRecord(environments, PRODUCTION)
	if (!production) return undefined
	decode.onlyKeys(production, ['domain'], `environments.${PRODUCTION}`)
	const domain = decode.string(production, 'domain')
	if (!HOSTNAME.test(domain)) {
		throw refuse(
			`environments.${PRODUCTION}.domain must be a hostname in lowercase`,
		)
	}
	return domain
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
