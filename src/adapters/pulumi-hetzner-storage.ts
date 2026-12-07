import { createHash } from 'node:crypto'

import { R2_OBJECT_PERMISSIONS } from '../domain/hetzner-platform.ts'

import { optionsOf } from './pulumi.ts'

import type * as Cloudflare from '@pulumi/cloudflare'
import type * as Pulumi from '@pulumi/pulumi'
import type { PlatformCredentials } from '../domain/platform.ts'
import type { NamedResource } from '../domain/resources.ts'

type StorageSdk = {
	readonly cloudflare: typeof Cloudflare
	readonly pulumi: typeof Pulumi
}
type StoragePlan = {
	readonly credentials: PlatformCredentials
	readonly buckets: readonly NamedResource[]
	readonly bucketAccess: boolean
	readonly stack: string
	readonly bucketImports: Readonly<Record<string, string>>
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
				optionsOf(plan.bucketImports[bucket.binding]),
			),
		]),
	)
	if (!plan.bucketAccess) return {}
	const resources = bucketScope(accountId, [...buckets.keys()].toSorted())
	const token = mintBucketToken(cloudflare, {
		resources,
		name: `${plan.stack}-r2`,
		dependencies: [...buckets.values()],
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
		readonly dependencies: Pulumi.Resource[]
	},
): Cloudflare.ApiToken {
	const { name, resources, dependencies } = options
	return new cloudflare.ApiToken(
		'r2-access',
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
			dependsOn: dependencies,
			additionalSecretOutputs: ['value'],
		},
	)
}
