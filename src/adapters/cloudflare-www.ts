import { ask, decode, resultOf, resultsOf } from './cloudflare-api.ts'
import { NOT_FOUND } from './http.ts'

import type { Fields } from '../domain/decode.ts'
import type { Zone } from '../domain/hostname.ts'
import type { Account } from './cloudflare-api.ts'

const PHASE = 'http_request_dynamic_redirect'
const PLACEHOLDER = '192.0.2.0'
const MOVED_PERMANENTLY = 301

export type WwwRedirect = {
	readonly zone: Zone
	readonly hostname: string
	readonly owner: string
}

function dnsPath({ zone }: WwwRedirect): string {
	return `/zones/${encodeURIComponent(zone.id)}/dns_records`
}

async function recordsAt(
	account: Account,
	redirect: WwwRedirect,
	hostname: string,
): Promise<readonly Fields[]> {
	return resultsOf(
		await ask(
			account,
			'GET',
			`${dnsPath(redirect)}?name.exact=${encodeURIComponent(hostname)}&per_page=2`,
		),
		`look up the DNS records of ${hostname}`,
	)
}

function dnsRecord({ hostname, owner }: WwwRedirect): Fields {
	return {
		type: 'A',
		name: hostname,
		content: PLACEHOLDER,
		proxied: true,
		comment: `nextnode:www=${owner}`,
	}
}

export async function inspectWwwDns(
	account: Account,
	redirect: WwwRedirect,
	hasHostnameClaim: boolean,
): Promise<'existing' | 'vacant'> {
	const { hostname, zone } = redirect
	const [record, ...others] = await recordsAt(account, redirect, hostname)
	if (record) {
		const expected = Object.entries(dnsRecord(redirect))
		if (
			hasHostnameClaim &&
			!others.length &&
			expected.every(([field, setting]) => record[field] === setting)
		)
			return 'existing'
		throw new Error(
			`${hostname} already has DNS records outside this redirect`,
		)
	}
	if ((await recordsAt(account, redirect, `*.${zone.name}`)).length)
		throw new Error(`${hostname} may already be served by wildcard DNS`)
	return 'vacant'
}

export async function createWwwDns(
	account: Account,
	redirect: WwwRedirect,
): Promise<void> {
	const reply = await ask(
		account,
		'POST',
		dnsPath(redirect),
		dnsRecord(redirect),
	)
	resultOf(
		reply,
		`create proxied DNS for ${redirect.hostname}`,
		'the DNS record',
	)
}

type RedirectRule = Fields & {
	readonly ref: string
	readonly action: 'redirect'
	readonly expression: string
	readonly action_parameters: {
		readonly from_value: {
			readonly status_code: number
			readonly target_url: { readonly expression: string }
			readonly preserve_query_string: boolean
		}
	}
}

function ruleFor(
	{ zone, hostname, owner }: WwwRedirect,
	isEnabled: boolean,
): RedirectRule {
	return {
		ref: `nextnode_www_${owner.replace('/', '_')}`,
		description: `NextNode redirect ${hostname} to ${zone.name}`,
		action: 'redirect',
		expression: `http.host eq "${hostname}"`,
		enabled: isEnabled,
		action_parameters: {
			from_value: {
				status_code: MOVED_PERMANENTLY,
				target_url: {
					expression: `concat("https://${zone.name}", raw.http.request.uri.path)`,
				},
				preserve_query_string: true,
			},
		},
	}
}

function matchesRedirect(rule: Fields, expected: RedirectRule): boolean {
	if (
		rule.action !== expected.action ||
		rule.expression !== expected.expression
	)
		return false
	const parameters = decode.optionalRecord(rule, 'action_parameters')
	const fromValue =
		parameters && decode.optionalRecord(parameters, 'from_value')
	const target = fromValue && decode.optionalRecord(fromValue, 'target_url')
	const desired = expected.action_parameters.from_value
	return (
		fromValue?.status_code === desired.status_code &&
		fromValue.preserve_query_string === desired.preserve_query_string &&
		target?.expression === desired.target_url.expression
	)
}

type RuleWrite = {
	readonly method: 'POST' | 'PATCH'
	readonly path: string
	readonly body: Fields
}

type RuleDesired = {
	readonly intent: 'stage' | 'enable' | 'disable'
	readonly hasHostnameClaim: boolean
}

function ruleChange(
	ruleset: Fields,
	path: string,
	redirect: WwwRedirect,
	{ intent, hasHostnameClaim }: RuleDesired,
): RuleWrite | undefined {
	const { zone, hostname } = redirect
	const isEnabled = intent === 'enable'
	const expected = ruleFor(redirect, isEnabled)
	const rules = decode.records(ruleset, 'rules')
	const owned = rules.find(rule => rule.ref === expected.ref)
	if (owned && (!hasHostnameClaim || !matchesRedirect(owned, expected)))
		throw new Error(
			`The Single Redirect reference for ${hostname} already exists without the expected ownership or configuration`,
		)
	if (
		intent !== 'disable' &&
		rules.some(rule => rule !== owned && rule.enabled !== false)
	)
		throw new Error(
			`An existing Single Redirect in ${zone.name} may already handle ${hostname}`,
		)
	const rulesPath = `${path}/${encodeURIComponent(decode.string(ruleset, 'id'))}/rules`
	if (!owned) {
		if (intent === 'disable') return undefined
		return { method: 'POST', path: rulesPath, body: expected }
	}
	if (decode.boolean(owned, 'enabled') === isEnabled) return undefined
	const rulePath = `${rulesPath}/${encodeURIComponent(decode.string(owned, 'id'))}`
	return { method: 'PATCH', path: rulePath, body: expected }
}

export async function prepareWwwRule(
	account: Account,
	redirect: WwwRedirect,
	desired: RuleDesired,
): Promise<RuleWrite | undefined> {
	const { zone } = redirect
	const path = `/zones/${encodeURIComponent(zone.id)}/rulesets`
	const phase = `${path}/phases/${PHASE}/entrypoint`
	const reply = await ask(account, 'GET', phase)
	if (reply.status === NOT_FOUND) {
		if (desired.intent === 'disable') return undefined
		return {
			method: 'POST',
			path,
			body: {
				name: 'default',
				kind: 'zone',
				phase: PHASE,
				rules: [ruleFor(redirect, desired.intent === 'enable')],
			},
		}
	}
	const ruleset = resultOf(
		reply,
		`read Single Redirects for ${zone.name}`,
		'the ruleset',
	)
	return ruleChange(ruleset, path, redirect, desired)
}

export async function writeWwwRule(
	account: Account,
	{ hostname }: WwwRedirect,
	change: RuleWrite | undefined,
): Promise<void> {
	if (!change) return
	const { method, path, body } = change
	const reply = await ask(account, method, path, body)
	resultOf(
		reply,
		`configure the Single Redirect for ${hostname}`,
		'the Single Redirect ruleset',
	)
}
