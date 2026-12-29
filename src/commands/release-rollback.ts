import { writeLog } from '../adapters/github.ts'
import { causeOf } from '../domain/refusal.ts'
import { releaseFailure } from '../domain/release-failure.ts'
import {
	formatDistributionPlain,
	formatRevisionPlain,
	HEALTH_BUDGET_MS,
	MS_PER_SECOND,
	rollbackMessage,
	sameDistribution,
	servesUploadedVersion,
} from '../domain/release-policy.ts'

import type {
	AttemptedRelease,
	ReleaseIssue,
	ServingRevision,
} from '../domain/release-policy.ts'
import type { HealthProbe, ReleaseTarget } from './release-policy.ts'

const CONFIRMATIONS_AFTER_ROLLBACK = 2

export type RollbackContext = {
	readonly target: ReleaseTarget
	readonly checkHealth: HealthProbe
	readonly previous: ServingRevision | undefined
	readonly attempted: AttemptedRelease
	readonly issue: ReleaseIssue
	readonly restoredHealthPath: (revision: ServingRevision) => Promise<string>
}

type ContextWithPrevious = Omit<RollbackContext, 'previous'> & {
	readonly previous: ServingRevision
}

export function matchesAttempted(
	active: ServingRevision,
	version: string,
	attemptedDeploymentId: string | undefined,
): boolean {
	if (!servesUploadedVersion(active, version)) return false
	return !attemptedDeploymentId || active.id === attemptedDeploymentId
}

async function confirmFailedRevisionServes(
	context: ContextWithPrevious,
): Promise<AttemptedRelease> {
	const { attempted, issue, previous } = context
	let active: ServingRevision | undefined
	try {
		active = await context.target.currentServing()
	} catch (error: unknown) {
		const restoreError = `could not confirm active deployment before rollback: ${causeOf(error)}`
		writeLog(restoreError)
		throw releaseFailure({
			kind: 'restore-failed',
			previous,
			attempted,
			issue,
			restoreError,
		})
	}
	writeLog(
		active
			? `Active deployment before rollback: ${formatRevisionPlain(active)}`
			: 'No active deployment found before rollback',
	)
	if (
		!active ||
		!matchesAttempted(active, attempted.version, attempted.deploymentId)
	) {
		writeLog(
			`Active deployment does not match failed upload ${attempted.version}; aborting rollback`,
		)
		throw releaseFailure({
			kind: 'drifted',
			previous,
			attempted,
			observed: active,
			issue,
		})
	}
	return { ...attempted, deploymentId: active.id }
}

async function verifyRestoredRevision(
	context: ContextWithPrevious,
	restoredId: string,
): Promise<ServingRevision> {
	let verified: ServingRevision | undefined
	try {
		verified = await context.target.currentServing()
	} catch (error: unknown) {
		const restoreError = `created rollback deployment ${restoredId}, but verification read failed: ${causeOf(error)}`
		writeLog(restoreError)
		throw releaseFailure({
			kind: 'restore-failed',
			previous: context.previous,
			attempted: context.attempted,
			issue: context.issue,
			restoreError,
		})
	}
	writeLog(
		verified
			? `Verified active deployment after rollback: ${formatRevisionPlain(verified)}`
			: 'Verified active deployment after rollback: none',
	)
	if (
		!verified ||
		verified.id !== restoredId ||
		!sameDistribution(verified.distribution, context.previous.distribution)
	) {
		throw releaseFailure({
			kind: 'restore-unverified',
			previous: context.previous,
			attempted: context.attempted,
			restoredId,
			observed: verified,
			issue: context.issue,
		})
	}
	return verified
}

async function restoreAndVerifyActive(
	context: ContextWithPrevious,
): Promise<ServingRevision> {
	const { target, previous, attempted, issue } = context
	writeLog(
		`Confirmed failed version ${attempted.version} is serving (${attempted.deploymentId}); restoring ${formatDistributionPlain(previous.distribution)} from ${previous.id}`,
	)
	let restoredId: string
	try {
		restoredId = await target.restore(
			previous,
			rollbackMessage(attempted.commit, attempted.version, issue.kind),
		)
	} catch (error: unknown) {
		const restoreError = causeOf(error)
		writeLog(`Restore failed: ${restoreError}`)
		throw releaseFailure({
			kind: 'restore-failed',
			previous,
			attempted,
			issue,
			restoreError,
		})
	}
	writeLog(`Created rollback deployment: ${restoredId}`)
	return verifyRestoredRevision(context, restoredId)
}

async function verifyRestoredHealth(
	context: ContextWithPrevious,
	verified: ServingRevision,
): Promise<never> {
	const path = await context
		.restoredHealthPath(verified)
		.catch((error: unknown): never => {
			const reason = causeOf(error)
			writeLog(`Post-rollback health check unavailable: ${reason}`)
			throw releaseFailure({
				kind: 'restored-health-unavailable',
				previous: context.previous,
				attempted: context.attempted,
				restored: verified,
				issue: context.issue,
				reason,
			})
		})
	const restoredHealthUrl = `${context.attempted.url}${path}`
	writeLog(
		`Probing restored deployment at ${restoredHealthUrl} (${HEALTH_BUDGET_MS / MS_PER_SECOND}s budget)`,
	)
	const recovery = await context.checkHealth(restoredHealthUrl, {
		budgetMs: HEALTH_BUDGET_MS,
		confirmations: CONFIRMATIONS_AFTER_ROLLBACK,
	})
	if (!recovery.ok) {
		throw releaseFailure({
			kind: 'restored-unhealthy',
			previous: context.previous,
			attempted: context.attempted,
			restored: verified,
			issue: context.issue,
			recoveryHealthFailure: recovery.failure,
		})
	}
	writeLog(
		`Rollback verified: ${formatRevisionPlain(verified)} serving and ${restoredHealthUrl} answered HTTP ${recovery.status}`,
	)
	throw releaseFailure({
		kind: 'restored',
		previous: context.previous,
		attempted: context.attempted,
		restored: verified,
		issue: context.issue,
		restoredHealthUrl,
		restoredStatus: recovery.status,
	})
}

export async function rollbackRelease(
	context: RollbackContext,
): Promise<never> {
	if (!context.previous) {
		writeLog(
			`No previous deployment captured before upload; skipping rollback for ${context.attempted.version}`,
		)
		throw releaseFailure({
			kind: 'no-previous',
			attempted: context.attempted,
			issue: context.issue,
		})
	}
	const withPrevious = { ...context, previous: context.previous }
	const attempted = await confirmFailedRevisionServes(withPrevious)
	const confirmed = { ...withPrevious, attempted }
	const verified = await restoreAndVerifyActive(confirmed)
	return verifyRestoredHealth(confirmed, verified)
}
