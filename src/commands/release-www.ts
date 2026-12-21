import {
	createWwwDns,
	inspectWwwDns,
	prepareWwwRule,
	writeWwwRule,
} from '../adapters/cloudflare-www.ts'
import { hostnameHolder, listZones } from '../adapters/cloudflare.ts'
import { annotateWarning } from '../adapters/github.ts'
import {
	claimHolder,
	reserveOwnership,
} from '../adapters/resource-ownership.ts'
import { zoneFor } from '../domain/hostname.ts'
import { HOSTNAME } from '../domain/nextnode-environments.ts'
import { hostnameClaimKey } from '../domain/ownership.ts'
import { causeOf } from '../domain/refusal.ts'

import type { Account } from '../adapters/cloudflare-api.ts'
import type { WwwRedirect } from '../adapters/cloudflare-www.ts'
import type { StateBackend } from '../adapters/cloudflare.ts'
import type { Fact } from '../domain/deploy-summary.ts'

type WwwRelease = {
	readonly account: Account
	readonly backend: StateBackend
	readonly owner: string
	readonly file: string
	readonly apex: string | undefined
	readonly enabled: boolean
}

async function reconcile(
	{ account, backend, owner, file, enabled }: WwwRelease,
	redirect: WwwRedirect,
): Promise<Fact> {
	const { hostname, zone } = redirect
	const key = hostnameClaimKey(hostname)
	const holder = await claimHolder(backend, key)
	const hasHostnameClaim = holder === owner
	if (!enabled) {
		if (hasHostnameClaim) {
			const change = await prepareWwwRule(account, redirect, {
				enabled,
				hasHostnameClaim,
			})
			await writeWwwRule(account, redirect, change)
		}
		return ['`www` redirect', 'Disabled by `www = false`']
	}
	if (holder && !hasHostnameClaim)
		throw new Error(`${hostname} is already reserved by ${holder}`)
	if (await hostnameHolder(account, hostname))
		throw new Error(`${hostname} is already attached to a Worker`)
	const dns = await inspectWwwDns(account, redirect, hasHostnameClaim)
	const change = await prepareWwwRule(account, redirect, {
		enabled,
		hasHostnameClaim,
	})
	if (!hasHostnameClaim)
		await reserveOwnership(backend, { owner, keys: [key] }, file)
	await writeWwwRule(account, redirect, change)
	if (dns === 'vacant') await createWwwDns(account, redirect)
	return [
		'`www` redirect',
		`Configured HTTP 301 from ${hostname} to https://${zone.name}`,
	]
}

export async function releaseWww(input: WwwRelease): Promise<readonly Fact[]> {
	const { account, apex, owner } = input
	if (!apex) return []
	const hostname = `www.${apex}`
	if (!HOSTNAME.test(hostname)) return []
	try {
		const zones = await listZones(account)
		const zone = zoneFor(apex, zones)
		if (!zone || zone.name !== apex) return []
		if (zoneFor(hostname, zones)?.id !== zone.id)
			throw new Error(`${hostname} has its own Cloudflare zone`)
		return [await reconcile(input, { zone, hostname, owner })]
	} catch (error: unknown) {
		const cause = causeOf(error)
		annotateWarning(
			`Could not configure the ${hostname} redirect: ${cause}`,
		)
		return [['`www` redirect', `Could not reconcile ${hostname}. ${cause}`]]
	}
}
