import { scratchDirectory } from '../adapters/artifact-files.ts'
import { accountOf } from '../adapters/cloudflare-api.ts'
import { retainedStores } from '../adapters/cloudflare-stores.ts'
import {
	currentWorkerDeployment,
	restoreWorkerDeployment,
	tagWorker,
} from '../adapters/cloudflare.ts'
import { inGroup } from '../adapters/github.ts'
import { runInOrder, stream } from '../adapters/processes.ts'
import { converge } from '../adapters/pulumi.ts'
import {
	appSecrets,
	cloudflareCredentials,
	provisioningCredentials,
} from '../adapters/vault.ts'
import {
	prepareWrangler,
	readUpload,
	withWranglerSecrets,
} from '../adapters/wrangler.ts'
import { applyMigrations, upload } from '../domain/deploy-commands.ts'
import { hasResources, NOTHING_PROVISIONED } from '../domain/resources.ts'
import { migratedDatabases, releaseConfig } from '../domain/wrangler-config.ts'

import { claimWorker } from './release-claims.ts'
import { executeDirectRelease } from './release-policy.ts'
import { restoredWorkerHealthPath } from './release-subject.ts'

import type { Account } from '../adapters/cloudflare-api.ts'
import type { StateBackend } from '../adapters/cloudflare.ts'
import type { Uploaded } from '../adapters/wrangler.ts'
import type { WorkerDeclaration } from '../domain/declaration.ts'
import type { Fact, Released } from '../domain/deploy-summary.ts'
import type {
	CloudflareCredentials,
	PlatformCredentials,
} from '../domain/platform.ts'
import type {
	Provisioned,
	ResourcePlan,
	RetainedStores,
} from '../domain/resources.ts'
import type { Subject } from '../domain/subject.ts'
import type { Release } from '../domain/wrangler-config.ts'
import type { ReleaseContext } from './deploy-job.ts'
import type { ReleasedRevision, ReleaseTarget } from './release-policy.ts'

type Stack = {
	readonly backend: StateBackend
	readonly project: string
	readonly stack: string
}

const WORKERS_DEV = /^https:\/\/\S+\.workers\.dev$/

type WorkerCredentials =
	| {
			readonly kind: 'cloudflare'
			readonly credentials: CloudflareCredentials
	  }
	| {
			readonly kind: 'provisioning'
			readonly credentials: PlatformCredentials
	  }

async function readWorkerCredentials(
	plan: ResourcePlan,
	context: ReleaseContext,
): Promise<WorkerCredentials> {
	if (!hasResources(plan)) {
		return {
			kind: 'cloudflare',
			credentials: await cloudflareCredentials(
				context.identity,
				context.vault,
			),
		}
	}
	return {
		kind: 'provisioning',
		credentials: await provisioningCredentials(
			context.identity,
			context.vault,
		),
	}
}

type WorkerReleaseInput = {
	readonly release: Release
	readonly account: Account
	readonly context: ReleaseContext
	readonly secrets: Readonly<Record<string, string>>
}

function cloudflareWorkerTarget(input: WorkerReleaseInput): ReleaseTarget {
	const { release, account, context, secrets } = input
	return {
		currentServing: () => currentWorkerDeployment(account, release.name),
		deploy: async () => {
			const uploaded = await uploadRelease(
				release,
				account,
				context,
				secrets,
			)
			return {
				url: addressOf(release.declaration, uploaded),
				version: uploaded.version,
			}
		},
		// Wrangler keeps every secret it is not given, so only this release's own secret
		// upload can make Cloudflare refuse to restore the version it replaced.
		restore: (previous, reason) =>
			restoreWorkerDeployment(account, release.name, {
				target: previous,
				message: reason,
				isForced: Object.keys(secrets).length > 0,
			}),
	}
}

function releasedWorkerFacts(
	released: ReleasedRevision,
	commit: string,
	{ declaration, plan }: Release,
): readonly Fact[] {
	return [
		['Address', released.url],
		['Commit', `\`${commit}\``],
		['Version', `\`${released.version}\``],
		['Deployment', `\`${released.deploymentId}\``],
		['Previous deployment', released.previousSummary],
		[
			'Health',
			`\`${declaration.healthPath}\` answered HTTP ${released.healthStatus}`,
		],
		...resourceFacts(plan),
	]
}

export async function releaseWorker(
	subject: Subject,
	declaration: WorkerDeclaration,
	context: ReleaseContext,
): Promise<Released> {
	const { deployable, resources: plan } = subject
	const { owner, repository, repositoryId, headSha } = context.event
	const isExternal = Boolean(context.vault.external)
	const fetched = await readWorkerCredentials(plan, context)
	const account = accountOf(fetched.credentials)
	const secrets = await appSecrets(
		context,
		declaration.secrets,
		deployable.environment,
	)
	const { tags, backend, isFirstHostnameAttachment, retained } =
		await claimWorker(
			account,
			{ repository, repositoryId, deployable, declaration, plan },
			isExternal ? owner : undefined,
		)
	const provisioned = await provision(
		{ project: repository, stack: deployable.name, backend },
		plan,
		{ fetched, account, retained },
	)
	const release: Release = {
		name: deployable.name,
		declaration,
		plan,
		provisioned,
		artifact: context.artifact,
	}
	const released = await executeDirectRelease({
		commit: headSha,
		healthPath: declaration.healthPath,
		restoredHealthPath: revision =>
			restoredWorkerHealthPath(context, account, deployable, revision),
		isFirstHostnameAttachment,
		target: cloudflareWorkerTarget({ release, account, context, secrets }),
	})
	// Tag after health verification so a metadata failure cannot block rollback.
	await tagWorker(account, deployable.name, tags)
	return {
		name: deployable.name,
		url: released.url,
		facts: releasedWorkerFacts(released, headSha, release),
	}
}

type Platform = {
	readonly fetched: WorkerCredentials
	readonly account: Account
	readonly retained: RetainedStores | undefined
}

// One Pulumi project per repository, one stack per deployable.
async function provision(
	stack: Stack,
	plan: ResourcePlan,
	{ fetched, account, retained }: Platform,
): Promise<Provisioned> {
	if (fetched.kind !== 'provisioning') return NOTHING_PROVISIONED
	return inGroup('Provision the databases and buckets', async () =>
		converge({
			...stack,
			plan,
			retained: retained ?? (await retainedStores(account, plan)),
			credentials: fetched.credentials,
			workDirectory: scratchDirectory('pulumi'),
		}),
	)
}

async function uploadRelease(
	release: Release,
	account: Account,
	context: ReleaseContext,
	secrets: Readonly<Record<string, string>>,
): Promise<Uploaded> {
	const wrangler = prepareWrangler(
		context.root,
		releaseConfig(release),
		account,
	)
	const migrations = migratedDatabases(release).map(database =>
		applyMigrations(wrangler.program, wrangler.config, database),
	)
	await inGroup('Apply the migrations', () =>
		runInOrder(migrations, wrangler.directory, wrangler.environment),
	)
	await inGroup('Upload the Worker', () =>
		withWranglerSecrets(wrangler, secrets, file =>
			stream(
				upload(
					wrangler.program,
					wrangler.config,
					context.event.headSha,
					file,
				),
				wrangler.directory,
				wrangler.environment,
			),
		),
	)
	return readUpload(wrangler)
}

function addressOf(declaration: WorkerDeclaration, uploaded: Uploaded): string {
	if (declaration.domain) return `https://${declaration.domain}`
	const address = uploaded.targets.find(target => WORKERS_DEV.test(target))
	if (!address) throw new Error('Wrangler reported no address for the Worker')
	return address
}

function resourceFacts(plan: ResourcePlan): readonly Fact[] {
	return [
		...plan.databases.map((database): Fact => [
			`D1 \`${database.binding}\``,
			database.name,
		]),
		...plan.buckets.map((bucket): Fact => [
			`R2 \`${bucket.binding}\``,
			bucket.name,
		]),
	]
}
