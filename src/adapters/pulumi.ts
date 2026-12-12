import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

import { decoder } from '../domain/decode.ts'

import { toolEnvironment } from './environment.ts'
import { stream } from './processes.ts'
import { installPulumi, pinnedArchive } from './pulumi-cli.ts'

import type * as CloudflareProvider from '@pulumi/cloudflare'
import type { CustomResourceOptions } from '@pulumi/pulumi'
import type { Deployment, Stack } from '@pulumi/pulumi/automation/index.js'
import type { PlatformCredentials } from '../domain/platform.ts'
import type {
	NamedResource,
	Provisioned,
	ResourcePlan,
	RetainedStores,
} from '../domain/resources.ts'
import type { StateBackend } from './cloudflare.ts'

export type StackConfiguration = {
	readonly project: string
	readonly stack: string
	readonly credentials: PlatformCredentials
	readonly backend: StateBackend
	readonly workDirectory: string
}

export type Convergence = StackConfiguration & {
	readonly plan: ResourcePlan
	readonly retained: RetainedStores
}

export type ProviderArchive = {
	readonly name: string
	readonly version: string
	readonly sha256: string
}

type CloudflareSdk = typeof CloudflareProvider
type Program = () => Promise<Record<string, unknown>>

// The import id of a store, by binding.
export type Imports = {
	readonly databases: Readonly<Record<string, string>>
	readonly buckets: Readonly<Record<string, string>>
}

const DATABASE_TYPE = 'cloudflare:index/d1Database:D1Database'
const BUCKET_TYPE = 'cloudflare:index/r2Bucket:R2Bucket'
const BUCKET_JURISDICTION = 'default'

// A binding removed from the file leaves its data in the account for a person to delete.
export const KEPT = { retainOnDelete: true }

const decode = decoder(message => new Error(`Pulumi: ${message}`))

export function optionsOf(importId: string | undefined): CustomResourceOptions {
	return importId ? { ...KEPT, import: importId } : KEPT
}

export type ManagedResource = {
	readonly urn: string
	readonly id: string | undefined
}

export function managedResourcesIn(
	exported: Deployment,
): readonly ManagedResource[] {
	const state = decode.record(exported.deployment, 'the state of the stack')
	if (!state.resources) return []
	return decode.records(state, 'resources').map(resource => ({
		urn: decode.string(resource, 'urn'),
		id: decode.optionalString(resource, 'id'),
	}))
}

// The URNs of the resources the state holds. A top-level URN ends with ::type::name.
export function managedIn(exported: Deployment): readonly string[] {
	return managedResourcesIn(exported).map(resource => resource.urn)
}

// A store the account holds and the state lost, as when its binding left the file and
// came back, is imported with its data instead of created again.
export function importsOf(
	retained: RetainedStores,
	managed: readonly string[],
	accountId: string,
): Imports {
	const isLost =
		(type: string) =>
		({ binding }: NamedResource): boolean =>
			!managed.some(urn => urn.endsWith(`::${type}::${binding}`))
	return {
		databases: Object.fromEntries(
			retained.databases
				.filter(isLost(DATABASE_TYPE))
				.map(({ binding, id }) => [binding, `${accountId}/${id}`]),
		),
		buckets: Object.fromEntries(
			retained.buckets
				.filter(isLost(BUCKET_TYPE))
				.map(({ binding, name }) => [
					binding,
					`${accountId}/${name}/${BUCKET_JURISDICTION}`,
				]),
		),
	}
}

function databaseIdsOf(output: unknown): Provisioned {
	return decode.stringRecord(output, 'the databases of the stack')
}

function resourcesOf(
	cloudflare: CloudflareSdk,
	plan: ResourcePlan,
	accountId: string,
	imports: Imports,
): Program {
	return () => {
		const databases = plan.databases.map(
			({ binding, name }) =>
				[
					binding,
					new cloudflare.D1Database(
						binding,
						{ accountId, name },
						optionsOf(imports.databases[binding]),
					).id,
				] as const,
		)
		const buckets = plan.buckets.map(
			({ binding, name }) =>
				new cloudflare.R2Bucket(
					binding,
					{ accountId, name },
					optionsOf(imports.buckets[binding]),
				).name,
		)
		return Promise.resolve({
			databaseIds: Object.fromEntries(databases),
			buckets,
		})
	}
}

function environmentOf({
	backend,
	credentials,
}: StackConfiguration): Record<string, string> {
	return {
		AWS_ACCESS_KEY_ID: backend.keys.accessKeyId,
		AWS_SECRET_ACCESS_KEY: backend.keys.secretAccessKey,
		AWS_REGION: backend.keys.region,
		PULUMI_CONFIG_PASSPHRASE: credentials.statePassphrase,
		CLOUDFLARE_API_TOKEN: credentials.cloudflareToken,
		PULUMI_SKIP_UPDATE_CHECK: 'true',
	}
}

async function installProvider(
	cli: string,
	home: string,
	provider: ProviderArchive,
): Promise<void> {
	const { name, version, sha256 } = provider
	const archive = `pulumi-resource-${name}-v${version}-linux-amd64.tar.gz`
	const path = join(cli, archive)
	const url = `https://github.com/pulumi/pulumi-${name}/releases/download/v${version}/${archive}`
	writeFileSync(path, await pinnedArchive(url, sha256))
	await stream(
		{
			program: join(cli, 'bin', 'pulumi'),
			args: [
				'plugin',
				'install',
				'resource',
				name,
				version,
				'--file',
				path,
			],
		},
		cli,
		toolEnvironment({ PULUMI_HOME: home }),
	)
}

export async function openStack(
	configuration: StackConfiguration,
	providers: readonly ProviderArchive[] = [],
): Promise<Stack> {
	const { workDirectory } = configuration
	const cli = join(workDirectory, 'cli')
	const project = join(workDirectory, 'project')
	const home = join(workDirectory, 'pulumi')
	mkdirSync(project, { recursive: true })
	const [automation] = await Promise.all([
		import('@pulumi/pulumi/automation/index.js'),
		installPulumi(cli),
	])
	const envVars = environmentOf(configuration)
	if (providers.length) {
		await Promise.all(
			providers.map(provider => installProvider(cli, home, provider)),
		)
		Object.assign(envVars, {
			PULUMI_HOME: home,
			PULUMI_DISABLE_AUTOMATIC_PLUGIN_ACQUISITION: 'true',
		})
	}
	const workspace = await automation.LocalWorkspace.create({
		workDir: project,
		pulumiCommand: await automation.PulumiCommand.get({ root: cli }),
		secretsProvider: 'passphrase',
		projectSettings: {
			name: configuration.project,
			runtime: 'nodejs',
			backend: { url: configuration.backend.url },
		},
		envVars,
	})
	return automation.Stack.createOrSelect(configuration.stack, workspace)
}

// The databases and buckets a Worker binds are created when missing and kept when removed from the declaration.
export async function converge(convergence: Convergence): Promise<Provisioned> {
	const [cloudflare, stack] = await Promise.all([
		import('@pulumi/cloudflare'),
		openStack(convergence),
	])
	const accountId = convergence.credentials.cloudflareAccount
	const imports = importsOf(
		convergence.retained,
		managedIn(await stack.exportStack()),
		accountId,
	)
	const { outputs } = await stack.up({
		program: resourcesOf(cloudflare, convergence.plan, accountId, imports),
		onOutput: text => process.stdout.write(text),
		refresh: true,
	})
	return databaseIdsOf(outputs.databaseIds?.value)
}
