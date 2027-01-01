import { scratchDirectory } from '../adapters/artifact-files.ts'
import { accountOf } from '../adapters/cloudflare-api.ts'
import {
	currentWorkerDeployment,
	restoreWorkerDeployment,
} from '../adapters/cloudflare-deployments.ts'
import { retainedStores } from '../adapters/cloudflare-stores.ts'
import {
	readWorkerSchedules,
	replaceWorkerSchedules,
	tagWorker,
} from '../adapters/cloudflare.ts'
import { inGroup } from '../adapters/github.ts'
import { converge } from '../adapters/pulumi.ts'
import { isExternalOwner } from '../domain/platform.ts'
import { WorkerTagFailure } from '../domain/release-failure.ts'
import { hasResources, NOTHING_PROVISIONED } from '../domain/resources.ts'

import { claimWorker } from './release-claims.ts'
import { executeDirectRelease } from './release-policy.ts'
import { restoredWorkerHealthPath } from './release-subject.ts'
import { uploadRelease } from './release-worker-upload.ts'

import type { Account } from '../adapters/cloudflare-api.ts'
import type { StateBackend } from '../adapters/cloudflare.ts'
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
import type { VerifiedSchedules } from './release-schedules.ts'
import type { WorkerReleaseInput } from './release-worker-upload.ts'

type Stack = {
	readonly backend: StateBackend
	readonly project: string
	readonly stack: string
}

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
			credentials: await context.credentials.cloudflare(),
		}
	}
	return {
		kind: 'provisioning',
		credentials: await context.credentials.provisioning(),
	}
}

function cloudflareWorkerTarget(input: WorkerReleaseInput): ReleaseTarget {
	const {
		release: {
			name,
			declaration: { crons },
		},
		account,
		secrets,
	} = input
	return {
		currentServing: () => currentWorkerDeployment(account, name),
		deploy: () => uploadRelease(input),
		...(crons && {
			schedules: {
				desired: crons,
				read: () => readWorkerSchedules(account, name),
				replace: schedules =>
					replaceWorkerSchedules(account, name, schedules),
			},
		}),
		// Wrangler keeps every secret it is not given, so only this release's own secret
		// upload can make Cloudflare refuse to restore the version it replaced.
		restore: (previous, reason) =>
			restoreWorkerDeployment(account, name, {
				target: previous,
				message: reason,
				isForced: Object.keys(secrets).length > 0,
			}),
	}
}

function formatSchedules({ kind, crons }: VerifiedSchedules): string {
	const list = `\`${JSON.stringify(crons)}\``
	if (kind === 'current') return `Already current: ${list}`
	return crons.length
		? `Replaced and verified: ${list}`
		: 'Cleared and verified'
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
		...(released.schedules
			? [
					[
						'Cron schedules',
						formatSchedules(released.schedules),
					] satisfies Fact,
				]
			: []),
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
	const isExternal = isExternalOwner(owner)
	const fetched = await readWorkerCredentials(plan, context)
	const account = accountOf(fetched.credentials)
	const secrets = await context.credentials.application(
		declaration.secrets,
		deployable.environment,
	)
	const { tags, backend, finishWww, isFirstHostnameAttachment, retained } =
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
	const facts = releasedWorkerFacts(released, headSha, release)
	await confirmWorkerTags(account, deployable.name, { tags, facts })
	return {
		name: deployable.name,
		url: released.url,
		facts: [...facts, ...(await finishWww(context.declaredHostnames))],
	}
}

// Tag after health verification so a metadata failure cannot block rollback.
async function confirmWorkerTags(
	account: Account,
	worker: string,
	{
		tags,
		facts,
	}: { readonly tags: readonly string[]; readonly facts: readonly Fact[] },
): Promise<void> {
	try {
		await tagWorker(account, worker, tags)
	} catch (error: unknown) {
		throw new WorkerTagFailure(facts, error)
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
