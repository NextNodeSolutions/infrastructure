import { ask, decode, resultOf, resultsOf } from './cloudflare-api.ts'
import { hostnameHolder } from './cloudflare.ts'
import { isSuccess, NOT_FOUND } from './http.ts'

import type { Fields } from '../domain/decode.ts'
import type { HetznerRoute, PublicBucket } from '../domain/hetzner-release.ts'
import type { Account } from './cloudflare-api.ts'

const ADDRESS_TYPES = new Set(['A', 'AAAA', 'CNAME', 'NS', 'HTTPS', 'SVCB'])

async function recordsAt(
	account: Account,
	zone: string,
	hostname: string,
): Promise<readonly Fields[]> {
	const worker = await hostnameHolder(account, hostname)
	if (worker)
		throw new Error(`${hostname} already serves the Worker ${worker}`)
	const query = new URLSearchParams({ 'name.exact': hostname })
	const records = resultsOf(
		await ask(
			account,
			'GET',
			`/zones/${zone}/dns_records?${query.toString()}`,
		),
		`read DNS records for ${hostname}`,
	)
	return records.filter(
		record =>
			typeof record.type === 'string' && ADDRESS_TYPES.has(record.type),
	)
}

export async function existingRoute(
	account: Account,
	route: HetznerRoute,
	owner: string,
): Promise<string | undefined> {
	const records = await recordsAt(account, route.zone.id, route.hostname)
	if (
		records.length &&
		(records.length !== 1 ||
			records[0]?.type !== 'A' ||
			records[0].comment !== owner)
	) {
		throw new Error(
			`${route.hostname} already has a DNS address that belongs to another service`,
		)
	}
	if (route.mode === 'proxied') {
		const setting = resultOf(
			await ask(account, 'GET', `/zones/${route.zone.id}/settings/ssl`),
			`read TLS mode for ${route.zone.name}`,
			'SSL setting',
		)
		if (setting.value !== 'strict')
			throw new Error(
				`Set ${route.zone.name} to Cloudflare Full (strict) by an operator before deploying proxied Hetzner hosts`,
			)
	}
	const [record] = records
	if (!record) return undefined
	return `${route.zone.id}/${decode.string(record, 'id')}`
}

export async function refuseExistingPublicBucket(
	account: Account,
	bucket: PublicBucket,
): Promise<void> {
	const records = await recordsAt(account, bucket.zone.id, bucket.hostname)
	if (!records.length) return
	const domain = await ask(
		account,
		'GET',
		`/accounts/${account.id}/r2/buckets/${bucket.name}/domains/custom/${encodeURIComponent(bucket.hostname)}`,
	)
	if (isSuccess(domain)) return
	if (domain.status !== NOT_FOUND)
		resultOf(
			domain,
			`check the R2 custom domain for ${bucket.name}`,
			'custom domain',
		)
	throw new Error(
		`${bucket.hostname} already has an address outside the bucket ${bucket.name}`,
	)
}
