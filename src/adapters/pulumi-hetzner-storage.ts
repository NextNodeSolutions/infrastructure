import { createHash } from 'node:crypto'

import { R2_OBJECT_PERMISSIONS } from '../domain/hetzner-platform.ts'
import { POSTGRES_BACKUP_BUCKET } from '../domain/resources.ts'

import { isApiTokenActive } from './cloudflare-hetzner.ts'
import { optionsOf } from './pulumi.ts'

import type * as Cloudflare from '@pulumi/cloudflare'
import type * as Pulumi from '@pulumi/pulumi'
import type { PlatformCredentials } from '../domain/platform.ts'
import type { NamedResource } from '../domain/resources.ts'
import type { Account } from './cloudflare-api.ts'
import type { ManagedResource } from './pulumi.ts'

export type StorageSdk = {
	readonly cloudflare: typeof Cloudflare
	readonly pulumi: typeof Pulumi
}
export type StoragePlan = {
	readonly credentials: PlatformCredentials
	readonly buckets: readonly NamedResource[]
	readonly bucketImports: Readonly<Record<string, string>>
	readonly access: readonly BucketAccess[]
}

export type BucketAccess = {
	readonly purpose: 'application' | 'backups'
	readonly buckets: readonly NamedResource[]
	readonly logicalName: string
	readonly resources: string
}

const TOKEN_TYPE = 'cloudflare:index/apiToken:ApiToken'
const BUCKET_TYPE = 'cloudflare:index/r2Bucket:R2Bucket'

export function bucketAccessOf(
	plan: Pick<StoragePlan, 'credentials' | 'buckets'> & {
		readonly bucketAccess: boolean
		readonly postgres: boolean
	},
): readonly BucketAccess[] {
	const isBackup = (bucket: NamedResource): boolean =>
		plan.postgres && bucket.binding === POSTGRES_BACKUP_BUCKET
	const application = plan.buckets.filter(bucket => !isBackup(bucket))
	const backups = plan.buckets.filter(isBackup)
	const scopes = [
		...(plan.bucketAccess
			? [{ purpose: 'application', buckets: application } as const]
			: []),
		{ purpose: 'backups', buckets: backups } as const,
	]
	return scopes
		.filter(scope => scope.buckets.length)
		.map(scope => {
			const names = scope.buckets.map(bucket => bucket.name).toSorted()
			const resources = bucketScope(
				plan.credentials.cloudflareAccount,
				names,
			)
			const fingerprint = createHash('sha256')
				.update(resources)
				.digest('hex')
			return {
				purpose: scope.purpose,
				buckets: scope.buckets,
				logicalName: `r2-access-${fingerprint}`,
				resources,
			}
		})
}

export function missingBucketUrns(
	buckets: readonly NamedResource[],
	existing: readonly NamedResource[],
	managed: readonly string[],
): readonly string[] {
	const present = new Set(existing.map(bucket => bucket.binding))
	return managed.filter(urn =>
		buckets.some(
			({ binding }) =>
				!present.has(binding) &&
				urn.endsWith(`::${BUCKET_TYPE}::${binding}`),
		),
	)
}

export async function missingTokenUrns(
	account: Account,
	resources: readonly ManagedResource[],
): Promise<readonly string[]> {
	const tokens = resources.filter(
		({ urn, id }) => id && urn.includes(`::${TOKEN_TYPE}::`),
	)
	const checked = await Promise.all(
		tokens.map(async ({ urn, id }) => ({
			urn,
			isActive: id ? await isApiTokenActive(account, id) : false,
		})),
	)
	return checked.filter(({ isActive }) => !isActive).map(({ urn }) => urn)
}

export function preserveStorageUntilHealthy(
	managed: readonly string[],
	buckets: readonly NamedResource[],
	access: readonly BucketAccess[],
): string[] {
	const active = new Set(access.map(scope => scope.logicalName))
	const tokens = managed.filter(urn => {
		const [, , type, name] = urn.split('::')
		return type === TOKEN_TYPE && name && !active.has(name)
	})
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
	sdk: StorageSdk,
	plan: StoragePlan,
): Record<string, unknown> {
	const { cloudflare } = sdk
	const accountId = plan.credentials.cloudflareAccount
	const buckets = new Map(
		plan.buckets.map(bucket => [
			bucket.binding,
			new cloudflare.R2Bucket(
				bucket.binding,
				{ accountId, name: bucket.name },
				optionsOf(plan.bucketImports[bucket.binding]),
			),
		]),
	)
	return Object.fromEntries(
		plan.access.map(access => [
			access.purpose,
			storageEnvironment(sdk, accountId, access, buckets),
		]),
	)
}

function storageEnvironment(
	{ cloudflare, pulumi }: StorageSdk,
	accountId: string,
	access: BucketAccess,
	buckets: ReadonlyMap<string, Cloudflare.R2Bucket>,
): Record<string, unknown> {
	const dependencies = access.buckets.map(bucket => {
		const provisioned = buckets.get(bucket.binding)
		if (!provisioned)
			throw new Error(`Missing provisioned bucket ${bucket.binding}`)
		return provisioned
	})
	const token = mintBucketToken(cloudflare, access, dependencies)
	return {
		R2_ENDPOINT: `https://${accountId}.r2.cloudflarestorage.com`,
		R2_ACCESS_KEY_ID: token.id,
		R2_SECRET_ACCESS_KEY: pulumi
			.secret(token.value)
			.apply(tokenValue =>
				createHash('sha256').update(tokenValue).digest('hex'),
			),
		...Object.fromEntries(
			access.buckets.map(bucket => [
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
