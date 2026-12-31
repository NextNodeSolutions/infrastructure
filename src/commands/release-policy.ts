import { inGroup, writeLog } from '../adapters/github.ts'
import { checkHealth as probeHealth } from '../adapters/health.ts'
import { causeOf } from '../domain/refusal.ts'
import { releaseFailure } from '../domain/release-failure.ts'
import {
	formatRevision,
	healthBudgetMs,
	MS_PER_SECOND,
} from '../domain/release-policy.ts'

import {
	captureServing,
	confirmUploadedServes,
	pinUploadedDeployment,
	readUploadedDeployment,
} from './release-identity.ts'
import { rollbackRelease } from './release-rollback.ts'
import { captureSchedules, reconcileSchedules } from './release-schedules.ts'

import type { HealthCheckOptions } from '../adapters/health.ts'
import type {
	AttemptedRelease,
	HealthResult,
	ReleaseIssue,
	ScheduleFailure,
	ServingRevision,
} from '../domain/release-policy.ts'
import type { ReadActiveDeployment } from './release-identity.ts'
import type { RollbackContext } from './release-rollback.ts'
import type {
	ManagedSchedules,
	ScheduleSnapshot,
	VerifiedSchedules,
} from './release-schedules.ts'

const CONFIRMATIONS_FIRST_DEPLOY = 1
const CONFIRMATIONS_WITH_PREVIOUS = 2

export type DeployedRevision = {
	readonly url: string
	readonly version: string
}

export type ReleaseTarget = {
	readonly currentServing: ReadActiveDeployment
	readonly deploy: () => Promise<DeployedRevision>
	readonly schedules?: ManagedSchedules
	readonly restore: (
		previous: ServingRevision,
		reason: string,
	) => Promise<string>
}

export type HealthProbe = (
	url: string,
	options: HealthCheckOptions,
) => Promise<HealthResult>

export type DirectReleaseRequest = {
	readonly commit: string
	readonly healthPath: string
	readonly restoredHealthPath: (revision: ServingRevision) => Promise<string>
	readonly isFirstHostnameAttachment: boolean
	readonly target: ReleaseTarget
	readonly checkHealth?: HealthProbe
}

export type ReleasedRevision = {
	readonly url: string
	readonly version: string
	readonly deploymentId: string
	readonly previousSummary: string
	readonly healthStatus: number
	readonly schedules: VerifiedSchedules | undefined
}

type HealthCheckPlan = {
	readonly healthUrl: string
	readonly isFirstHostnameAttachment: boolean
	readonly hasPrevious: boolean
}

async function verifyDeploymentHealth(
	plan: HealthCheckPlan,
	checkHealth: HealthProbe,
): Promise<HealthResult> {
	const budgetMs = healthBudgetMs(plan.isFirstHostnameAttachment)
	const confirmations = plan.hasPrevious
		? CONFIRMATIONS_WITH_PREVIOUS
		: CONFIRMATIONS_FIRST_DEPLOY
	return inGroup('Verify production health', async () => {
		writeLog(
			`Probing ${plan.healthUrl} (${budgetMs / MS_PER_SECOND}s budget, ${plan.isFirstHostnameAttachment ? 'first hostname attachment' : 'existing target'})`,
		)
		const health = await checkHealth(plan.healthUrl, {
			budgetMs,
			confirmations,
		})
		writeLog(
			health.ok
				? `Healthy: ${plan.healthUrl} answered HTTP ${health.status}`
				: `Unhealthy: ${health.failure.url} failed within ${health.failure.budgetSeconds}s (last answer: ${health.failure.lastAnswer})`,
		)
		return health
	})
}

type ReleaseAttempt = Omit<RollbackContext, 'issue'>

function rollback(
	attempt: ReleaseAttempt,
	issue: ReleaseIssue,
): Promise<never> {
	return inGroup('Automatic rollback', () =>
		rollbackRelease({ ...attempt, issue }),
	)
}

async function finalizeSchedules(
	attempt: ReleaseAttempt,
	schedules: ScheduleSnapshot,
): Promise<VerifiedSchedules> {
	const { target, attempted } = attempt
	const cron = await inGroup('Reconcile cron schedules', () =>
		reconcileSchedules({
			...schedules,
			confirmActive: async () => {
				await confirmUploadedServes(target.currentServing, attempted)
			},
		}),
	)
	if (cron.kind === 'verified') return cron.schedules
	const issue: ReleaseIssue = { kind: 'schedules', failure: cron }
	if (cron.kind === 'rollback-safe') return rollback(attempt, issue)
	throw schedulesUnverified(attempt, cron)
}

function schedulesUnverified(
	{ attempted, previous }: Pick<ReleaseAttempt, 'attempted' | 'previous'>,
	failure: ScheduleFailure,
): Error {
	return releaseFailure({
		kind: 'schedules-unverified',
		attempted,
		previous,
		issue: { kind: 'schedules', failure },
	})
}

async function confirmRelease(
	attempt: ReleaseAttempt,
	healthStatus: number,
	schedules: ScheduleSnapshot | undefined,
): Promise<ReleasedRevision> {
	const { target, attempted, previous } = attempt
	let deploymentId: string
	try {
		deploymentId = await confirmUploadedServes(
			target.currentServing,
			attempted,
		)
	} catch (error: unknown) {
		if (!schedules) throw error
		throw schedulesUnverified(attempt, {
			reason: causeOf(error),
			recovery: 'Stopped before writing cron schedules.',
		})
	}
	const confirmed = { ...attempt, attempted: { ...attempted, deploymentId } }
	return {
		url: attempted.url,
		version: attempted.version,
		deploymentId,
		previousSummary: previous
			? formatRevision(previous)
			: 'none (first deployment)',
		healthStatus,
		schedules: schedules && (await finalizeSchedules(confirmed, schedules)),
	}
}

async function identifyUploadedRelease(
	currentServing: ReadActiveDeployment,
	upload: Omit<AttemptedRelease, 'deploymentId'>,
	previous: ServingRevision | undefined,
	hasManagedSchedules: boolean,
): Promise<AttemptedRelease> {
	const { version } = upload
	if (!hasManagedSchedules) {
		return {
			...upload,
			deploymentId: await readUploadedDeployment(currentServing, version),
		}
	}
	try {
		return {
			...upload,
			deploymentId: await pinUploadedDeployment(
				currentServing,
				version,
				previous,
			),
		}
	} catch (error: unknown) {
		throw schedulesUnverified(
			{ attempted: { ...upload, deploymentId: undefined }, previous },
			{
				reason: causeOf(error),
				recovery: 'Stopped before health and cron reconciliation.',
			},
		)
	}
}

export async function executeDirectRelease(
	request: DirectReleaseRequest,
): Promise<ReleasedRevision> {
	const checkHealth = request.checkHealth ?? probeHealth
	const {
		target,
		commit,
		healthPath,
		isFirstHostnameAttachment,
		restoredHealthPath,
	} = request
	const previous = await captureServing(target.currentServing)
	const schedules =
		target.schedules &&
		(await captureSchedules(target.schedules, Boolean(previous)))
	const deployed = await target.deploy()
	const healthUrl = `${deployed.url}${healthPath}`
	const upload = { ...deployed, commit, healthUrl }
	const attempted = await identifyUploadedRelease(
		target.currentServing,
		upload,
		previous,
		Boolean(schedules),
	)
	const attempt = {
		target,
		previous,
		checkHealth,
		attempted,
		restoredHealthPath,
	}
	const health = await verifyDeploymentHealth(
		{
			healthUrl,
			isFirstHostnameAttachment,
			hasPrevious: Boolean(previous),
		},
		checkHealth,
	)
	if (health.ok) return confirmRelease(attempt, health.status, schedules)
	return rollback(attempt, { kind: 'health', failure: health.failure })
}
