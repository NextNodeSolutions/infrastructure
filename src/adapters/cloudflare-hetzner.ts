import { ask, decode, resultOf, resultsOf } from './cloudflare-api.ts'
import { hostnameHolder } from './cloudflare.ts'
import { NOT_FOUND } from './http.ts'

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

function customDomainsPath(account: Account, bucket: PublicBucket): string {
	return `/accounts/${account.id}/r2/buckets/${bucket.name}/domains/custom`
}

type BucketDomain = { readonly enabled: boolean }

async function bucketDomain(
	account: Account,
	bucket: PublicBucket,
): Promise<BucketDomain | undefined> {
	const path = `${customDomainsPath(account, bucket)}/${encodeURIComponent(bucket.hostname)}`
	const reply = await ask(account, 'GET', path)
	if (reply.status === NOT_FOUND) return undefined
	const domain = resultOf(
		reply,
		`read the R2 custom domain for ${bucket.name}`,
		'custom domain',
	)
	const zoneId = decode.optionalString(domain, 'zoneId')
	if (
		decode.string(domain, 'domain') !== bucket.hostname ||
		(zoneId && zoneId !== bucket.zone.id)
	)
		throw new Error(
			`Cloudflare returned a different domain or zone for ${bucket.hostname}`,
		)
	if (typeof domain.enabled !== 'boolean')
		throw new Error(
			`Cloudflare did not report whether ${bucket.hostname} is enabled`,
		)
	return { enabled: domain.enabled }
}

export async function existingPublicBucket(
	account: Account,
	bucket: PublicBucket,
): Promise<boolean> {
	const records = await recordsAt(account, bucket.zone.id, bucket.hostname)
	if (!records.length) return false
	if (!(await bucketDomain(account, bucket)))
		throw new Error(
			`${bucket.hostname} already has an address outside the bucket ${bucket.name}`,
		)
	return true
}

export async function attachPublicBucket(
	account: Account,
	bucket: PublicBucket,
): Promise<void> {
	const path = customDomainsPath(account, bucket)
	const domain = await bucketDomain(account, bucket)
	if (domain?.enabled) return
	const reply = domain
		? await ask(
				account,
				'PUT',
				`${path}/${encodeURIComponent(bucket.hostname)}`,
				{ enabled: true },
			)
		: await ask(account, 'POST', path, {
				domain: bucket.hostname,
				enabled: true,
				zoneId: bucket.zone.id,
			})
	resultOf(
		reply,
		`enable ${bucket.hostname} on the R2 bucket ${bucket.name}`,
		'custom domain',
	)
}

export async function isApiTokenActive(
	account: Account,
	tokenId: string,
): Promise<boolean> {
	const reply = await ask(
		account,
		'GET',
		`/user/tokens/${encodeURIComponent(tokenId)}`,
	)
	if (reply.status === NOT_FOUND) return false
	const token = resultOf(reply, `read API token ${tokenId}`, 'API token')
	return decode.optionalString(token, 'status') === 'active'
}
