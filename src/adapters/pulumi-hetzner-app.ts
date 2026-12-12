import { APP_PROVIDERS } from '../domain/hetzner-platform.ts'
import { POSTGRES_ADMIN, POSTGRES_APP } from '../domain/hetzner-release.ts'

import { accountOf } from './cloudflare-api.ts'
import { attachPublicBucket } from './cloudflare-hetzner.ts'
import { writeLog } from './github.ts'
import { decodeResources } from './pulumi-hetzner-output.ts'
import {
	bucketAccessOf,
	missingBucketUrns,
	missingTokenUrns,
	objectStorage,
	preserveStorageUntilHealthy,
} from './pulumi-hetzner-storage.ts'
import {
	KEPT,
	importsOf,
	managedIn,
	managedResourcesIn,
	openStack,
} from './pulumi.ts'

import type * as Cloudflare from '@pulumi/cloudflare'
import type * as Pulumi from '@pulumi/pulumi'
import type { ImportResource, Stack } from '@pulumi/pulumi/automation/index.js'
import type * as Random from '@pulumi/random'
import type * as Tls from '@pulumi/tls'
import type { HetznerRoute, PublicBucket } from '../domain/hetzner-release.ts'
import type { NamedResource, RetainedStores } from '../domain/resources.ts'
import type { AppResources } from './pulumi-hetzner-output.ts'
import type { StackConfiguration } from './pulumi.ts'

type Sdk = {
	readonly cloudflare: typeof Cloudflare
	readonly random: typeof Random
	readonly tls: typeof Tls
	readonly pulumi: typeof Pulumi
}

export type AppProvision = StackConfiguration & {
	readonly ip: string
	readonly owner: string
	readonly routes: readonly HetznerRoute[]
	readonly buckets: readonly NamedResource[]
	readonly retained: RetainedStores
	readonly existingRoutes: ReadonlyMap<string, string>
	readonly publicBuckets: readonly PublicBucket[]
	readonly bucketAccess: boolean
	readonly postgres: boolean
	readonly generatedSecrets: readonly string[]
}

export type ProvisionedApp = AppResources & {
	readonly finishStorage: (() => Promise<void>) | undefined
}

const DNS_RECORD_TYPE = 'cloudflare:index/dnsRecord:DnsRecord'
const RECORD_TTL = 60
const AUTOMATIC_TTL = 1
const ORIGIN_VALIDITY_DAYS = 5475
const PASSWORD_LENGTH = 48
const DATABASE_ADMIN_URN = `::random:index/randomPassword:RandomPassword::${POSTGRES_ADMIN}`

function certificateFor(
	{ cloudflare, tls }: Sdk,
	hostname: string,
): {
	readonly certificate: Pulumi.Output<string>
	readonly privateKey: Pulumi.Output<string>
} {
	const key = new tls.PrivateKey(
		hostname,
		{ algorithm: 'ECDSA', ecdsaCurve: 'P256' },
		KEPT,
	)
	const request = new tls.CertRequest(
		hostname,
		{
			privateKeyPem: key.privateKeyPem,
			dnsNames: [hostname],
			subject: { commonName: hostname },
		},
		KEPT,
	)
	const origin = new cloudflare.OriginCaCertificate(
		hostname,
		{
			csr: request.certRequestPem,
			hostnames: [hostname],
			requestType: 'origin-ecc',
			requestedValidity: ORIGIN_VALIDITY_DAYS,
		},
		KEPT,
	)
	return { certificate: origin.certificate, privateKey: key.privateKeyPem }
}

function provisionRoutes(
	sdk: Sdk,
	plan: AppProvision,
): Record<string, unknown> {
	return Object.fromEntries(
		plan.routes.flatMap(route => {
			const proxied = route.mode === 'proxied'
			const record = new sdk.cloudflare.DnsRecord(
				route.hostname,
				{
					zoneId: route.zone.id,
					name: route.hostname,
					type: 'A',
					content: plan.ip,
					proxied,
					ttl: proxied ? AUTOMATIC_TTL : RECORD_TTL,
					comment: plan.owner,
				},
				{ ...KEPT, protect: false },
			)
			if (!proxied) return []
			const material = certificateFor(sdk, route.hostname)
			return [[route.hostname, record.id.apply(() => material)]]
		}),
	)
}

export async function provisionApp(
	plan: AppProvision,
): Promise<ProvisionedApp> {
	const [stack, cloudflare, random, tls, pulumi] = await Promise.all([
		openStack(plan, APP_PROVIDERS),
		import('@pulumi/cloudflare'),
		import('@pulumi/random'),
		import('@pulumi/tls'),
		import('@pulumi/pulumi'),
	])
	const sdk = { cloudflare, random, tls, pulumi }
	const account = accountOf(plan.credentials)
	const managed = await refreshMissingResources(stack, account, plan)
	const routes = missingDnsRecords(plan.existingRoutes, managed)
	if (routes.length)
		await stack.import({ resources: routes, generateCode: false })
	const { buckets: bucketImports } = importsOf(
		plan.retained,
		managed,
		plan.credentials.cloudflareAccount,
	)
	const access = bucketAccessOf(plan)
	const exclude = preserveStorageUntilHealthy(managed, plan.buckets, access)
	if (exclude.length)
		writeLog(
			'Superseded R2 credentials will stay active until application health is confirmed',
		)
	const shouldKeepPostgres =
		plan.postgres || managed.some(urn => urn.endsWith(DATABASE_ADMIN_URN))
	const program = appProgram(sdk, plan, access, shouldKeepPostgres)
	const { outputs } = await stack.up({
		program: () => program(bucketImports),
		exclude,
	})
	await Promise.all(
		plan.publicBuckets.map(bucket => attachPublicBucket(account, bucket)),
	)
	return {
		...decodeResources(outputs),
		finishStorage: exclude.length
			? async () => {
					await stack.up({ program: () => program({}) })
				}
			: undefined,
	}
}

function appProgram(
	sdk: Sdk,
	plan: AppProvision,
	access: ReturnType<typeof bucketAccessOf>,
	shouldKeepPostgres: boolean,
): (
	bucketImports: Readonly<Record<string, string>>,
) => Promise<Record<string, unknown>> {
	return async bucketImports => {
		const { pulumi, random } = sdk
		const secrets = Object.fromEntries(
			plan.generatedSecrets.map(name => [
				name,
				new random.RandomPassword(
					`generated-${name}`,
					{ length: PASSWORD_LENGTH, special: false },
					KEPT,
				).result,
			]),
		)
		return Promise.resolve({
			certificates: pulumi.secret(provisionRoutes(sdk, plan)),
			secrets: pulumi.secret(secrets),
			databasePasswords: pulumi.secret({
				...(shouldKeepPostgres && databasePasswords(random)),
			}),
			objectStorage: pulumi.secret(
				objectStorage(sdk, { ...plan, bucketImports, access }),
			),
		})
	}
}

function databasePasswords(
	random: typeof Random,
): Record<string, Pulumi.Output<string>> {
	return Object.fromEntries(
		[POSTGRES_ADMIN, POSTGRES_APP].map(name => [
			name,
			new random.RandomPassword(
				name,
				{ length: PASSWORD_LENGTH, special: false },
				KEPT,
			).result,
		]),
	)
}

async function refreshMissingResources(
	stack: Stack,
	account: ReturnType<typeof accountOf>,
	plan: AppProvision,
): Promise<readonly string[]> {
	const resources = managedResourcesIn(await stack.exportStack())
	const managed = resources.map(resource => resource.urn)
	const missingRoutes = managed.filter(urn =>
		plan.routes.some(
			({ hostname }) =>
				!plan.existingRoutes.has(hostname) &&
				urn.endsWith(`::${DNS_RECORD_TYPE}::${hostname}`),
		),
	)
	const target = [
		...missingRoutes,
		...missingBucketUrns(plan.buckets, plan.retained.buckets, managed),
		...(await missingTokenUrns(account, resources)),
	]
	if (!target.length) return managed
	writeLog(
		'Refresh DNS records, R2 buckets and tokens missing from Cloudflare before provisioning',
	)
	await stack.refresh({ target })
	return managedIn(await stack.exportStack())
}

function missingDnsRecords(
	records: ReadonlyMap<string, string>,
	managed: readonly string[],
): ImportResource[] {
	return [...records]
		.filter(
			([name]) =>
				!managed.some(urn =>
					urn.endsWith(`::${DNS_RECORD_TYPE}::${name}`),
				),
		)
		.map(([name, id]) => ({ name, id, type: DNS_RECORD_TYPE }))
}
