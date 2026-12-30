// Runtime variables that name the self-hosted Infisical endpoint and OIDC binding.
// Audience and environment stay pinned here so a repository cannot redirect OIDC minting
// to another service's audience.
export const VAULT_VARIABLES = {
	url: 'NEXTNODE_DEPLOY_INFISICAL_URL',
	identity: 'NEXTNODE_DEPLOY_INFISICAL_IDENTITY_ID',
	project: 'NEXTNODE_DEPLOY_INFISICAL_PROJECT_ID',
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
	readonly hostname: string
	readonly identity: string
	readonly project: string
	readonly environment: string
	readonly audience: string
}

export type TailnetStatus = {
	readonly backendState: string
	readonly magicDnsEnabled: boolean
	readonly magicDnsSuffix: string
	readonly peerHostnames: readonly string[]
}

const TRAILING_SLASHES = /\/+$/
const WHITESPACE = /\s/
const TAILNET_HOST =
	/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.ts\.net$/
const RUNNING_STATE = 'Running'

function parseVaultUrl(rawUrl: string | undefined): URL {
	const trimmed = rawUrl?.trim()
	if (!trimmed) {
		throw new Error(
			`${VAULT_VARIABLES.url} is not set: configure the Infisical HTTPS base URL as a GitHub Actions secret`,
		)
	}
	try {
		return new URL(trimmed)
	} catch (failure: unknown) {
		throw new Error(`${VAULT_VARIABLES.url} must be a valid HTTPS URL`, {
			cause: failure,
		})
	}
}

function normalizeVaultEndpoint(rawUrl: string | undefined): {
	readonly api: string
	readonly hostname: string
} {
	const parsed = parseVaultUrl(rawUrl)
	if (parsed.protocol !== 'https:' || parsed.port !== '') {
		throw new Error(
			`${VAULT_VARIABLES.url} must use https on the default port`,
		)
	}
	if (parsed.username || parsed.password || parsed.search || parsed.hash) {
		throw new Error(
			`${VAULT_VARIABLES.url} must be a base URL without credentials, query or fragment`,
		)
	}
	const hostname = parsed.hostname.toLowerCase()
	if (!TAILNET_HOST.test(hostname)) {
		throw new Error(
			`${VAULT_VARIABLES.url} must target a Tailscale MagicDNS host (<host>.<tailnet>.ts.net)`,
		)
	}
	const path = parsed.pathname.replace(TRAILING_SLASHES, '')
	if (path !== '' && path !== '/api') {
		throw new Error(
			`${VAULT_VARIABLES.url} must have an empty path or /api`,
		)
	}
	return { api: `https://${hostname}/api`, hostname }
}

function requiredIdentifier(
	rawIdentifier: string | undefined,
	variable: string,
): string {
	const trimmed = rawIdentifier?.trim()
	if (!trimmed) {
		throw new Error(
			`${variable} is not set: configure it as a GitHub Actions variable`,
		)
	}
	if (WHITESPACE.test(trimmed)) {
		throw new Error(`${variable} must not contain whitespace`)
	}
	return trimmed
}

export function decodeVaultConfig(raw: RawVaultConfig): VaultConfig {
	const { api, hostname } = normalizeVaultEndpoint(raw.url)
	return {
		api,
		hostname,
		identity: requiredIdentifier(raw.identity, VAULT_VARIABLES.identity),
		project: requiredIdentifier(raw.project, VAULT_VARIABLES.project),
		environment: VAULT_DEFAULTS.environment,
		audience: VAULT_DEFAULTS.audience,
	}
}

export function tailnetSuffix(status: TailnetStatus): string {
	return status.magicDnsSuffix.toLowerCase().replace(/\.$/, '')
}

// True when hostname is a reachable peer of a running tailnet with MagicDNS.
export function isTailnetPeer(
	hostname: string,
	status: TailnetStatus,
): boolean {
	return (
		status.backendState === RUNNING_STATE &&
		status.magicDnsEnabled &&
		status.peerHostnames.some(
			peer => peer.toLowerCase().replace(/\.$/, '') === hostname,
		)
	)
}

// Pinned private App-Vault Broker endpoint and OIDC audience for organization
// releases, kept in platform code so repository variables cannot redirect it.
export const APP_VAULT_BROKER = {
	hostLabel: 'ops',
	port: 8443,
	path: '/v1/secrets',
	audience: 'nextnode-app-vault-broker',
} as const

function runningTailnetSuffix(status: TailnetStatus): string {
	if (status.backendState !== RUNNING_STATE) {
		throw new Error(
			`Tailscale must be running before logging into the vault (state: ${status.backendState})`,
		)
	}
	const suffix = tailnetSuffix(status)
	if (!status.magicDnsEnabled || !suffix) {
		throw new Error('Tailscale MagicDNS must be enabled on this tailnet')
	}
	return suffix
}

// Ensures the configured vault hostname belongs to the live tailnet peer map before
// minting an OIDC JWT, preventing single-secret overrides from leaking a token off-tailnet.
export function refuseUntrustedTailnetHost(
	hostname: string,
	status: TailnetStatus,
	target: string = VAULT_VARIABLES.url,
): void {
	const suffix = runningTailnetSuffix(status)
	const expectedSuffix = `.${suffix}`
	const hostLabel = hostname.endsWith(expectedSuffix)
		? hostname.slice(0, -expectedSuffix.length)
		: ''
	if (!hostLabel || hostLabel.includes('.')) {
		throw new Error(`${target} does not belong to the connected tailnet`)
	}
	if (!isTailnetPeer(hostname, status)) {
		throw new Error(
			`${target} is not an accessible peer on the connected tailnet`,
		)
	}
}

// Derives the pinned private broker endpoint from the active tailnet and verifies
// the peer is live before minting an OIDC token.
export function appVaultBrokerEndpoint(status: TailnetStatus): {
	readonly hostname: string
	readonly url: string
} {
	const hostname = `${APP_VAULT_BROKER.hostLabel}.${runningTailnetSuffix(status)}`
	if (!TAILNET_HOST.test(hostname)) {
		throw new Error(
			'The application vault broker must target a Tailscale MagicDNS host (<host>.<tailnet>.ts.net)',
		)
	}
	refuseUntrustedTailnetHost(hostname, status, 'The application vault broker')
	return {
		hostname,
		url: `https://${hostname}:${APP_VAULT_BROKER.port}${APP_VAULT_BROKER.path}`,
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

export const HETZNER_SECRETS = {
	hetznerToken: 'HETZNER_API_TOKEN',
	tailscaleId: 'TS_OAUTH_CLIENT_ID',
	tailscaleSecret: 'TS_OAUTH_SECRET',
} as const

export const APP_VAULT_VARIABLES = {
	identity: 'NEXTNODE_APP_INFISICAL_IDENTITY_ID',
	project: 'NEXTNODE_APP_INFISICAL_PROJECT_ID',
} as const

export const TAILSCALE_CLIENT_VARIABLES = {
	dev: 'NEXTNODE_DEPLOY_TAILSCALE_DEV_CLIENT_ID',
	staging: 'NEXTNODE_DEPLOY_TAILSCALE_STAGING_CLIENT_ID',
	production: 'NEXTNODE_DEPLOY_TAILSCALE_PROD_CLIENT_ID',
} as const

export const APP_VAULT_AUDIENCE = 'nextnode-app-deploy'

export type HetznerCredentials = PlatformCredentials & {
	readonly [Name in keyof typeof HETZNER_SECRETS]: string
}

export type CloudflareCredentials = Pick<
	PlatformCredentials,
	'cloudflareToken' | 'cloudflareAccount'
>

// Only Release reads or writes this bucket, including its immutable ownership claims.
export const STATE_BUCKET = 'nextnode-ci-state'

// The workflow of each repository that every release runs in. npm trusts it per package by
// this file name alone.
const DEPLOY_WORKFLOW_FILE = 'deploy.yml'
export const EXTERNAL_WORKFLOW_FILE = 'nextnode.yml'
export const DEPLOY_WORKFLOW_PATH = `.github/workflows/${DEPLOY_WORKFLOW_FILE}`
// The only branch that deploys: the vault and Tailscale admit a push to it alone.
export const DEPLOY_BRANCH = 'main'
// The workflows of this repository that a repository's deploy.yml calls, at this
// repository's main, which the vault and Tailscale admit alone.
const PLATFORM_OWNER = 'NextNodeSolutions'
const PLATFORM_WORKFLOWS = `${PLATFORM_OWNER}/infrastructure/.github/workflows`
export const RELEASE_WORKFLOW = `${PLATFORM_WORKFLOWS}/deploy.yml@main`
export const RELEASE_WORKFLOW_REF = `${PLATFORM_WORKFLOWS}/deploy.yml@refs/heads/${DEPLOY_BRANCH}`
export const CHECKS_WORKFLOW = `${PLATFORM_WORKFLOWS}/checks.yml@main`
export const PLAN_WORKFLOW = `${PLATFORM_WORKFLOWS}/deploy-plan.yml@main`
export const NPM_WORKFLOW = `${PLATFORM_WORKFLOWS}/publish-npm.yml@main`
// The job of a repository's deploy.yml that calls RELEASE_WORKFLOW: GitHub names each
// called job after it.
export const RELEASE_CALLER_JOB = 'deploy'

// Static job-level variable set by each release-* job in deploy.yml, outside matrix control.
export const RELEASE_ENVIRONMENT_VARIABLE = 'RELEASE_ENVIRONMENT'

export const ENVIRONMENTS_SETUP = 'pnpm setup-environments'

export const NPM_REGISTRY = 'https://registry.npmjs.org'
export const NPM_PACKAGE_PAGE = 'https://www.npmjs.com/package'

// The public instance npm checks a provenance bundle against, as npm itself signs there.
export const SIGSTORE = {
	audience: 'sigstore',
	certificates: 'https://fulcio.sigstore.dev',
	transparencyLog: 'https://rekor.sigstore.dev',
	search: 'https://search.sigstore.dev/',
} as const

export const APP_SECRETS_VARIABLE = 'NEXTNODE_APP_SECRETS'

export const DIRECT_RELEASE_SECRETS = [
	...Object.values(PLATFORM_SECRETS),
	...Object.values(HETZNER_SECRETS),
	APP_SECRETS_VARIABLE,
]

export function isExternalOwner(owner: string): boolean {
	return owner.toLowerCase() !== PLATFORM_OWNER.toLowerCase()
}

export function callerFile(owner: string): string {
	return isExternalOwner(owner)
		? EXTERNAL_WORKFLOW_FILE
		: DEPLOY_WORKFLOW_FILE
}

export function releaseCredentialMode(
	owner: string,
	hasVault: boolean,
): 'vault' | 'github' {
	if (hasVault) return 'vault'
	if (isExternalOwner(owner)) return 'github'
	throw new Error(
		`${VAULT_VARIABLES.url} is required for organization releases`,
	)
}
