// Runtime variables that name the self-hosted Infisical endpoint and OIDC binding.
// None of these is a secret: the vault admits a run by the claims of its GitHub token
// over the private tailnet, never by knowing an id.
export const VAULT_VARIABLES = {
	url: 'NEXTNODE_DEPLOY_INFISICAL_URL',
	identity: 'NEXTNODE_DEPLOY_INFISICAL_IDENTITY_ID',
	project: 'NEXTNODE_DEPLOY_INFISICAL_PROJECT_ID',
	environment: 'NEXTNODE_DEPLOY_INFISICAL_ENVIRONMENT',
	audience: 'NEXTNODE_DEPLOY_INFISICAL_AUDIENCE',
} as const

export const VAULT_DEFAULTS = {
	environment: 'main',
	audience: 'nextnode-deploy',
} as const

export type RawVaultConfig = {
	readonly [Key in keyof typeof VAULT_VARIABLES]: string | undefined
}

export type VaultConfig = {
	readonly api: string
	readonly identity: string
	readonly project: string
	readonly environment: string
	readonly audience: string
}

const TRAILING_SLASHES = /\/+$/
const WHITESPACE = /\s/

function normalizeVaultApi(rawUrl: string | undefined): string {
	const trimmed = rawUrl?.trim()
	if (!trimmed) {
		throw new Error(
			`${VAULT_VARIABLES.url} is not set: configure the Infisical HTTPS base URL as a GitHub organization variable`,
		)
	}
	let parsed: URL
	try {
		parsed = new URL(trimmed)
	} catch (failure: unknown) {
		throw new Error(`${VAULT_VARIABLES.url} must be a valid HTTPS URL`, {
			cause: failure,
		})
	}
	if (parsed.protocol !== 'https:') {
		throw new Error(`${VAULT_VARIABLES.url} must use https`)
	}
	if (parsed.username || parsed.password || parsed.search || parsed.hash) {
		throw new Error(
			`${VAULT_VARIABLES.url} must be a base URL without credentials, query or fragment`,
		)
	}
	const path = parsed.pathname.replace(TRAILING_SLASHES, '')
	const apiPath = path.endsWith('/api') ? path : `${path}/api`
	return `${parsed.origin}${apiPath}`
}

function requiredIdentifier(
	rawIdentifier: string | undefined,
	variable: string,
): string {
	const trimmed = rawIdentifier?.trim()
	if (!trimmed) {
		throw new Error(
			`${variable} is not set: configure it as a GitHub organization variable`,
		)
	}
	if (WHITESPACE.test(trimmed)) {
		throw new Error(`${variable} must not contain whitespace`)
	}
	return trimmed
}

function optionalIdentifier(
	rawIdentifier: string | undefined,
	fallback: string,
	variable: string,
): string {
	const trimmed = rawIdentifier?.trim()
	if (!trimmed) return fallback
	if (WHITESPACE.test(trimmed)) {
		throw new Error(`${variable} must not contain whitespace`)
	}
	return trimmed
}

export function decodeVaultConfig(raw: RawVaultConfig): VaultConfig {
	return {
		api: normalizeVaultApi(raw.url),
		identity: requiredIdentifier(raw.identity, VAULT_VARIABLES.identity),
		project: requiredIdentifier(raw.project, VAULT_VARIABLES.project),
		environment: optionalIdentifier(
			raw.environment,
			VAULT_DEFAULTS.environment,
			VAULT_VARIABLES.environment,
		),
		audience: optionalIdentifier(
			raw.audience,
			VAULT_DEFAULTS.audience,
			VAULT_VARIABLES.audience,
		),
	}
}

export const PLATFORM_SECRETS = {
	cloudflareToken: 'CLOUDFLARE_API_TOKEN',
	cloudflareAccount: 'CLOUDFLARE_ACCOUNT_ID',
	statePassphrase: 'PULUMI_CONFIG_PASSPHRASE',
} as const

export type PlatformCredentials = {
	readonly [Name in keyof typeof PLATFORM_SECRETS]: string
}

export type CloudflareCredentials = Pick<
	PlatformCredentials,
	'cloudflareToken' | 'cloudflareAccount'
>

// Only Release reads or writes this bucket, including its immutable ownership claims.
export const STATE_BUCKET = 'nextnode-central-deploy-state'

// The workflow every release runs in. npm trusts it per package by this file name alone.
export const DEPLOY_WORKFLOW_FILE = 'deploy.yml'
export const DEPLOY_WORKFLOW_PATH = `.github/workflows/${DEPLOY_WORKFLOW_FILE}`

export const NPM_REGISTRY = 'https://registry.npmjs.org'
export const NPM_PACKAGE_PAGE = 'https://www.npmjs.com/package'

// The public instance npm checks a provenance bundle against, as npm itself signs there.
export const SIGSTORE = {
	audience: 'sigstore',
	certificates: 'https://fulcio.sigstore.dev',
	transparencyLog: 'https://rekor.sigstore.dev',
	search: 'https://search.sigstore.dev/',
} as const
