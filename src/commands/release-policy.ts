import { inGroup, writeLog } from '../adapters/github.ts'
import { checkHealth as probeHealth } from '../adapters/health.ts'
import { causeOf } from '../domain/refusal.ts'
import {
	formatRevision,
	formatRevisionPlain,
	healthBudgetMs,
	MS_PER_SECOND,
	servesUploadedVersion,
} from '../domain/release-policy.ts'

import {
	matchesAttempted,
	rollbackAfterHealthFailure,
} from './release-rollback.ts'

import type { HealthCheckOptions } from '../adapters/health.ts'
import type { HealthResult, ServingRevision } from '../domain/release-policy.ts'

const CONFIRMATIONS_FIRST_DEPLOY = 1
const CONFIRMATIONS_WITH_PREVIOUS = 2

export type DeployedRevision = {
	readonly url: string
	readonly version: string
}

export type ReleaseTarget = {
	readonly currentServing: () => Promise<ServingRevision | undefined>
	readonly deploy: () => Promise<DeployedRevision>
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

export async function executeDirectRelease(
	request: DirectReleaseRequest,
): Promise<ReleasedRevision> {
	const checkHealth = request.checkHealth ?? probeHealth
	const { target, commit, healthPath, isFirstHostnameAttachment } = request
	const previous = await captureServing(target)
	const deployed = await target.deploy()
	const attemptedDeploymentId = await readUploadedDeployment(
		target,
		deployed.version,
	)
	const healthUrl = `${deployed.url}${healthPath}`
	const health = await verifyDeploymentHealth(
		{
			healthUrl,
			isFirstHostnameAttachment,
			hasPrevious: Boolean(previous),
		},
		checkHealth,
	)
	if (!health.ok) {
		return inGroup('Automatic rollback', () =>
			rollbackAfterHealthFailure({
				target,
				checkHealth,
				previous,
				deployed,
				attemptedDeploymentId,
				commit,
				healthUrl,
				healthFailure: health.failure,
				restoredHealthPath: request.restoredHealthPath,
			}),
		)
	}
	const active = await confirmUploadedServes(
		target,
		deployed.version,
		attemptedDeploymentId,
	)
	return {
		url: deployed.url,
		version: deployed.version,
		deploymentId: active.id,
		previousSummary: previous
			? formatRevision(previous)
			: 'none (first deployment)',
		healthStatus: health.status,
	}
}
