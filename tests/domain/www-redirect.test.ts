import { afterEach, expect, it, vi } from 'vitest'

import { committedSubject } from '../../src/commands/release-subject.ts'
import { releaseWww } from '../../src/commands/release-www.ts'

import type { GitHub } from '../../src/adapters/github-api.ts'
import type { PushEvent } from '../../src/domain/occasion.ts'

const event: PushEvent = {
	owner: 'example',
	repository: 'site',
	repositoryId: '123',
	visibility: 'private',
	defaultBranch: 'main',
	ref: 'refs/heads/main',
	headSha: 'a'.repeat(40),
	trigger: 'push',
}

const worker = 'main = "src/index.ts"\ncompatibility_date = "2026-01-01"\n'

const redirect = {
	account: { id: 'account', token: 'unit-only' },
	backend: {
		objectEndpoint: 'https://ownership.example/state/',
		keys: {
			accessKeyId: 'unit-only',
			secretAccessKey: 'unit-only',
			region: 'auto',
		},
		url: 's3://state',
	},
	owner: '123/site-web',
	file: 'web/nextnode.toml',
	domain: 'example.com',
	enabled: true,
}

function committedFiles(files: Readonly<Record<string, string>>): GitHub {
	return {
		get: async path => {
			const file = new URL(path, 'https://api.github.example')
			const content = files[file.pathname.slice('/contents/'.length)]
			if (
				file.searchParams.get('ref') !== event.headSha ||
				content === undefined
			)
				throw new Error(`Unexpected GitHub request: ${path}`)
			return { status: 200, text: content }
		},
		post: async path => {
			throw new Error(`Unexpected GitHub write: ${path}`)
		},
	}
}

afterEach(() => vi.restoreAllMocks())

it('leaves a vacant www hostname for the Worker that declares it in the same commit', async () => {
	const api = committedFiles({
		'web/package.json': '{"name":"web"}',
		'web/nextnode.toml': `${worker}\n[environments.production]\ndomain = "example.com"\n`,
		'www/package.json': '{"name":"www"}',
		'www/nextnode.toml': `${worker}\n[environments.production]\ndomain = "www.example.com"\n`,
	})
	const subject = await committedSubject(api, event, {
		name: 'site-web',
		kind: 'worker',
		package: 'web',
		directory: 'web',
		environment: 'production',
		approval: true,
		executor: 'pnpm',
		siblings: ['www'],
	})
	const request = vi
		.spyOn(globalThis, 'fetch')
		.mockImplementation(async (url, init) => {
			if (typeof url !== 'string')
				throw new Error('Expected a URL string')
			if (
				url.startsWith('https://api.cloudflare.com/client/v4/zones?') &&
				init?.method === 'GET'
			) {
				return Response.json({
					result: [{ id: 'zone', name: 'example.com' }],
					result_info: { total_pages: 1 },
				})
			}
			throw new Error(`Unexpected request: ${init?.method} ${url}`)
		})
	await expect(
		releaseWww({
			...subject,
			...redirect,
		}),
	).resolves.toEqual([
		[
			'`www` redirect',
			'Skipped because www.example.com is declared in this repository',
		],
	])
	expect(request).toHaveBeenCalledTimes(1)
})

const dnsPath = '/client/v4/zones/zone/dns_records'
const rulesetsPath = '/client/v4/zones/zone/rulesets'
const ownershipPath = '/state/ownership/hostnames/www.example.com'
const placeholder = {
	name: 'www.example.com',
	type: 'A',
	content: '192.0.2.0',
	proxied: true,
	comment: 'nextnode:www=123/site-web',
}
const foreignRecord = {
	name: 'www.example.com',
	type: 'CNAME',
	content: 'other.example',
	proxied: true,
}
const stagedRule = {
	id: 'redirect-rule',
	ref: 'nextnode_www_123_site-web',
	expression: 'http.host eq "www.example.com"',
	enabled: false,
	action: 'redirect',
	action_parameters: {
		from_value: {
			status_code: 301,
			preserve_query_string: true,
			target_url: {
				expression:
					'concat("https://example.com", raw.http.request.uri.path)',
			},
		},
	},
}

it.each([
	{ step: 'DNS creation', dnsWriteSucceeds: false },
	{ step: 'the activation ruleset lookup', dnsWriteSucceeds: true },
])(
	'keeps the redirect inactive when a foreign CNAME appears during $step',
	async ({ dnsWriteSucceeds }) => {
		let records: readonly (typeof placeholder | typeof foreignRecord)[] = []
		const requests: string[] = []
		const ruleBodies: unknown[] = []
		vi.spyOn(globalThis, 'fetch').mockImplementation(async (url, init) => {
			if (typeof url !== 'string')
				throw new Error('Expected a URL string')
			const request = `${init?.method} ${new URL(url).pathname}`
			requests.push(request)
			switch (request) {
				case 'GET /client/v4/zones':
					return Response.json({
						result: [{ id: 'zone', name: 'example.com' }],
						result_info: { total_pages: 1 },
					})
				case `GET ${ownershipPath}`:
					return new Response(null, { status: 404 })
				case `PUT ${ownershipPath}`:
					return new Response(null, { status: 201 })
				case 'GET /client/v4/accounts/account/workers/domains':
					return Response.json({ result: [] })
				case `GET ${rulesetsPath}/phases/http_request_dynamic_redirect/entrypoint`:
					if (!records.length)
						return new Response(null, { status: 404 })
					records = [foreignRecord]
					return Response.json({
						result: { id: 'redirect-set', rules: [stagedRule] },
					})
				case `POST ${rulesetsPath}`:
				case `PATCH ${rulesetsPath}/redirect-set/rules/redirect-rule`:
					ruleBodies.push(init?.body)
					return Response.json({ result: { id: 'redirect-set' } })
				case `GET ${dnsPath}`:
					return Response.json({ result: records })
				case `POST ${dnsPath}`:
					if (dnsWriteSucceeds) {
						records = [placeholder]
						return Response.json({ result: { id: 'placeholder' } })
					}
					return Response.json(
						{
							errors: [
								{
									message:
										'A CNAME already exists with that host',
								},
							],
						},
						{ status: 400 },
					)
				default:
					throw new Error(`Unexpected request: ${request}`)
			}
		})
		const declaredHostnames = new Set<string>()
		const reason = dnsWriteSucceeds
			? 'already has DNS records outside this redirect'
			: 'A CNAME already exists with that host'
		await expect(
			releaseWww({ ...redirect, declaredHostnames }),
		).resolves.toEqual([
			['`www` redirect', expect.stringContaining(reason)],
		])
		expect(ruleBodies).toEqual([expect.stringContaining('"enabled":false')])
		expect(requests).toContain(`POST ${dnsPath}`)
	},
)
