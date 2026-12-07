import { createHash } from 'node:crypto'

import { R2_OBJECT_PERMISSIONS } from '../domain/hetzner-platform.ts'

import type * as Cloudflare from '@pulumi/cloudflare'
import type * as Pulumi from '@pulumi/pulumi'
import type { PublicBucket } from '../domain/hetzner-release.ts'
import type { PlatformCredentials } from '../domain/platform.ts'
import type { NamedResource } from '../domain/resources.ts'

const KEPT = { retainOnDelete: true }
const TOKEN_SCOPE_LENGTH = 12

type StorageSdk = {
	readonly cloudflare: typeof Cloudflare
	readonly pulumi: typeof Pulumi
}
type StoragePlan = {
	readonly credentials: PlatformCredentials
	readonly buckets: readonly NamedResource[]
	readonly publicBuckets: readonly PublicBucket[]
	readonly bucketAccess: boolean
	readonly stack: string
}

function bucketScope(account: string, names: readonly string[]): string {
	return JSON.stringify(
		Object.fromEntries(
			names.map(name => [
				`com.cloudflare.edge.r2.bucket.${account}_default_${name}`,
				'*',
			]),
		),
	)
}

function makePublicBuckets(
	cloudflare: typeof Cloudflare,
	plan: StoragePlan,
	buckets: ReadonlyMap<string, Cloudflare.R2Bucket>,
): readonly Cloudflare.R2CustomDomain[] {
	return plan.publicBuckets.map(bucket => {
		const resource = buckets.get(bucket.name)
		if (!resource)
			throw new Error(
				`Public bucket ${bucket.name} is absent from the resource plan`,
			)
		return new cloudflare.R2CustomDomain(
			bucket.hostname,
			{
				accountId: plan.credentials.cloudflareAccount,
				bucketName: resource.name,
				domain: bucket.hostname,
				zoneId: bucket.zone.id,
				enabled: true,
			},
			KEPT,
		)
	})
}

export function objectStorage(
	{ cloudflare, pulumi }: StorageSdk,
	plan: StoragePlan,
): Record<string, unknown> {
	const accountId = plan.credentials.cloudflareAccount
	const buckets = new Map(
		plan.buckets.map(bucket => [
			bucket.name,
			new cloudflare.R2Bucket(
				bucket.binding,
				{ accountId, name: bucket.name },
				KEPT,
			),
		]),
	)
	const domains = makePublicBuckets(cloudflare, plan, buckets)
	if (!plan.bucketAccess) return {}
	const resources = bucketScope(accountId, [...buckets.keys()].toSorted())
	const scope = createHash('sha256')
		.update(resources)
		.digest('hex')
		.slice(0, TOKEN_SCOPE_LENGTH)
	const token = mintBucketToken(cloudflare, {
		resources,
		name: `${plan.stack}-r2-${scope}`,
		scope,
		dependencies: [...buckets.values(), ...domains],
	})
	return {
		R2_ENDPOINT: `https://${accountId}.r2.cloudflarestorage.com`,
		R2_ACCESS_KEY_ID: token.id,
		R2_SECRET_ACCESS_KEY: pulumi
			.secret(token.value)
			.apply(tokenValue =>
				createHash('sha256').update(tokenValue).digest('hex'),
			),
		...Object.fromEntries(
			plan.buckets.map(bucket => [
				`R2_BUCKET_${bucket.binding}`,
				bucket.name,
			]),
		),
	}
}

function mintBucketToken(
	cloudflare: typeof Cloudflare,
	options: {
		readonly resources: string
		readonly name: string
		readonly scope: string
		readonly dependencies: Pulumi.Resource[]
	},
): Cloudflare.ApiToken {
	const { name, scope, resources, dependencies } = options
	return new cloudflare.ApiToken(
		`r2-${scope}`,
		{
			name,
			policies: [
				{
					effect: 'allow',
					permissionGroups: R2_OBJECT_PERMISSIONS.map(id => ({ id })),
					resources,
				},
			],
		},
		{
			...KEPT,
			dependsOn: dependencies,
			additionalSecretOutputs: ['value'],
		},
	)
}
