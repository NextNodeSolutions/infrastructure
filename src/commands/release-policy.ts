import { inGroup, writeLog } from '../adapters/github.ts'
import { checkHealth as probeHealth } from '../adapters/health.ts'
import { causeOf } from '../domain/refusal.ts'
import { releaseFailure } from '../domain/release-failure.ts'
import {
	formatRevision,
	formatRevisionPlain,
	healthBudgetMs,
	MS_PER_SECOND,
	servesUploadedVersion,
} from '../domain/release-policy.ts'

import { matchesAttempted, rollbackRelease } from './release-rollback.ts'
import { captureSchedules, reconcileSchedules } from './release-schedules.ts'

import type { HealthCheckOptions } from '../adapters/health.ts'
import type {
	AttemptedRelease,
	HealthResult,
	ReleaseIssue,
	ServingRevision,
} from '../domain/release-policy.ts'
import type { RollbackContext } from './release-rollback.ts'
import type { ManagedSchedules, ScheduleSnapshot } from './release-schedules.ts'

const CONFIRMATIONS_FIRST_DEPLOY = 1
const CONFIRMATIONS_WITH_PREVIOUS = 2

export type DeployedRevision = {
	readonly url: string
	readonly version: string
}

export type ReleaseTarget = {
	readonly currentServing: () => Promise<ServingRevision | undefined>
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
	readonly scheduleSummary: string | undefined
}

type HealthCheckPlan = {
	readonly healthUrl: string
	readonly isFirstHostnameAttachment: boolean
	readonly hasPrevious: boolean
}

async function captureServing(
	target: ReleaseTarget,
): Promise<ServingRevision | undefined> {
	return inGroup('Capture active revision', async () => {
		const serving = await target.currentServing()
		writeLog(
			serving
				? `Active deployment before upload: ${formatRevisionPlain(serving)}`
				: 'No active deployment before upload (first deployment)',
		)
		return serving
	})
}

async function readUploadedDeployment(
	target: ReleaseTarget,
	version: string,
): Promise<string | undefined> {
	try {
		const active = await target.currentServing()
		if (!active) return undefined
		writeLog(
			`Active deployment after upload: ${formatRevisionPlain(active)}`,
		)
		if (!servesUploadedVersion(active, version)) return undefined
		return active.id
	} catch (error: unknown) {
		writeLog(
			`Could not read active deployment after upload: ${causeOf(error)}`,
		)
		return undefined
	}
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

async function confirmUploadedServes(
	target: ReleaseTarget,
	version: string,
	attemptedDeploymentId: string | undefined,
): Promise<ServingRevision> {
	const active = await target.currentServing()
	if (active && matchesAttempted(active, version, attemptedDeploymentId)) {
		writeLog(
			`Verified active deployment after release: ${formatRevisionPlain(active)}`,
		)
		return active
	}
	const observed = active ? formatRevisionPlain(active) : 'none'
	throw new Error(
		`Refusing to mark release healthy: active deployment (${observed}) does not match uploaded version ${version}`,
	)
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
): Promise<string> {
	const { target, attempted, previous } = attempt
	const cron = await inGroup('Reconcile cron schedules', () =>
		reconcileSchedules({
			...schedules,
			confirmActive: async () => {
				await confirmUploadedServes(
					target,
					attempted.version,
					attempted.deploymentId,
				)
			},
		}),
	)
	if (cron.kind === 'verified') return cron.summary
	const issue: ReleaseIssue = { kind: 'schedules', failure: cron }
	if (cron.kind === 'rollback-safe') return rollback(attempt, issue)
	throw releaseFailure({
		kind: 'schedules-unverified',
		attempted,
		previous,
		issue,
	})
}

async function confirmRelease(
	attempt: ReleaseAttempt,
	healthStatus: number,
	schedules: ScheduleSnapshot | undefined,
): Promise<ReleasedRevision> {
	const { target, attempted, previous } = attempt
	const { url, version, deploymentId } = attempted
	const active = await confirmUploadedServes(target, version, deploymentId)
	const confirmed = {
		...attempt,
		attempted: { ...attempted, deploymentId: active.id },
	}
	return {
		url,
		version,
		deploymentId: active.id,
		previousSummary: previous
			? formatRevision(previous)
			: 'none (first deployment)',
		healthStatus,
		scheduleSummary:
			schedules && (await finalizeSchedules(confirmed, schedules)),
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
	const previous = await captureServing(target)
	const schedules = target.schedules && {
		target: target.schedules,
		previous: await captureSchedules(target.schedules, Boolean(previous)),
	}
	const deployed = await target.deploy()
	const healthUrl = `${deployed.url}${healthPath}`
	const attempted: AttemptedRelease = {
		...deployed,
		commit,
		healthUrl,
		deploymentId: await readUploadedDeployment(target, deployed.version),
	}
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
