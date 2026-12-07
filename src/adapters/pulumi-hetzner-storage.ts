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
	readonly bucketImports: Readonly<Record<string, string>>
	readonly access: BucketAccess | undefined
}

type BucketAccess = {
	readonly logicalName: string
	readonly resources: string
}

const TOKEN_TYPE = 'cloudflare:index/apiToken:ApiToken'
const BUCKET_TYPE = 'cloudflare:index/r2Bucket:R2Bucket'

export function bucketAccessOf(
	plan: Pick<StoragePlan, 'credentials' | 'buckets'> & {
		readonly bucketAccess: boolean
	},
): BucketAccess | undefined {
	if (!plan.bucketAccess) return undefined
	const names = plan.buckets.map(bucket => bucket.name).toSorted()
	const resources = bucketScope(plan.credentials.cloudflareAccount, names)
	const fingerprint = createHash('sha256').update(resources).digest('hex')
	return { logicalName: `r2-access-${fingerprint}`, resources }
}

export function preserveStorageUntilHealthy(
	managed: readonly string[],
	buckets: readonly NamedResource[],
	access: BucketAccess | undefined,
): string[] {
	const tokens = managed.filter(
		urn =>
			urn.includes(`::${TOKEN_TYPE}::`) &&
			!urn.endsWith(`::${access?.logicalName}`),
	)
	if (!tokens.length) return []
	const desiredBuckets = new Set(buckets.map(bucket => bucket.binding))
	const retainedBuckets = managed.filter(urn => {
		const [, , type, name] = urn.split('::')
		return type === BUCKET_TYPE && name && !desiredBuckets.has(name)
	})
	return [...tokens, ...retainedBuckets]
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
	const buckets = plan.buckets.map(
		bucket =>
			new cloudflare.R2Bucket(
				bucket.binding,
				{ accountId, name: bucket.name },
				optionsOf(plan.bucketImports[bucket.binding]),
			),
	)
	if (!plan.access) return {}
	const token = mintBucketToken(cloudflare, plan.access, buckets)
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
	{ logicalName, resources }: BucketAccess,
	dependencies: Pulumi.Resource[],
): Cloudflare.ApiToken {
	return new cloudflare.ApiToken(
		logicalName,
		{
			name: `nextnode-${logicalName}`,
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
