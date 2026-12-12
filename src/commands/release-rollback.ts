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
	HealthFailure,
	ServingRevision,
} from '../domain/release-policy.ts'
import type {
	DeployedRevision,
	HealthProbe,
	ReleaseTarget,
} from './release-policy.ts'

const CONFIRMATIONS_AFTER_ROLLBACK = 2

export type RollbackContext = {
	readonly target: ReleaseTarget
	readonly checkHealth: HealthProbe
	readonly previous: ServingRevision | undefined
	readonly deployed: DeployedRevision
	readonly attemptedDeploymentId: string | undefined
	readonly commit: string
	readonly healthUrl: string
	readonly healthFailure: HealthFailure
	readonly restoredHealthPath: (revision: ServingRevision) => Promise<string>
}

type ContextWithPrevious = Omit<RollbackContext, 'previous'> & {
	readonly previous: ServingRevision
}

type VerifiedRollbackContext = ContextWithPrevious & {
	readonly attempted: AttemptedRelease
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
	baseAttempted: AttemptedRelease,
): Promise<AttemptedRelease> {
	let active: ServingRevision | undefined
	try {
		active = await context.target.currentServing()
	} catch (error: unknown) {
		const restoreError = `could not confirm active deployment before rollback: ${causeOf(error)}`
		writeLog(restoreError)
		throw releaseFailure({
			kind: 'restore-failed',
			previous: context.previous,
			attempted: baseAttempted,
			healthFailure: context.healthFailure,
			restoreError,
		})
	}
	writeLog(
		active
			? `Active deployment after failed health check: ${formatRevisionPlain(active)}`
			: 'No active deployment found after failed health check',
	)
	if (
		!active ||
		!matchesAttempted(
			active,
			context.deployed.version,
			context.attemptedDeploymentId,
		)
	) {
		writeLog(
			`Active deployment does not match failed upload ${context.deployed.version}; aborting rollback`,
		)
		throw releaseFailure({
			kind: 'drifted',
			previous: context.previous,
			attempted: baseAttempted,
			observed: active,
			healthFailure: context.healthFailure,
		})
	}
	return { ...baseAttempted, deploymentId: active.id }
}

async function verifyRestoredRevision(
	context: VerifiedRollbackContext,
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
			healthFailure: context.healthFailure,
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
			healthFailure: context.healthFailure,
		})
	}
	return verified
}

async function restoreAndVerifyActive(
	context: VerifiedRollbackContext,
): Promise<ServingRevision> {
	const { target, previous, attempted, commit, deployed, healthFailure } =
		context
	writeLog(
		`Confirmed failed version ${deployed.version} is serving (${attempted.deploymentId}); restoring ${formatDistributionPlain(previous.distribution)} from ${previous.id}`,
	)
	let restoredId: string
	try {
		restoredId = await target.restore(
			previous,
			rollbackMessage(commit, deployed.version),
		)
	} catch (error: unknown) {
		const restoreError = causeOf(error)
		writeLog(`Restore failed: ${restoreError}`)
		throw releaseFailure({
			kind: 'restore-failed',
			previous,
			attempted,
			healthFailure,
			restoreError,
		})
	}
	writeLog(`Created rollback deployment: ${restoredId}`)
	return verifyRestoredRevision(context, restoredId)
}

async function verifyRestoredHealth(
	context: VerifiedRollbackContext,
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
				healthFailure: context.healthFailure,
				reason,
			})
		})
	const restoredHealthUrl = `${context.deployed.url}${path}`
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
			healthFailure: context.healthFailure,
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
		healthFailure: context.healthFailure,
		restoredHealthUrl,
		restoredStatus: recovery.status,
	})
}

export async function rollbackAfterHealthFailure(
	context: RollbackContext,
): Promise<never> {
	const baseAttempted: AttemptedRelease = {
		commit: context.commit,
		url: context.deployed.url,
		healthUrl: context.healthUrl,
		version: context.deployed.version,
		deploymentId: context.attemptedDeploymentId,
	}
	if (!context.previous) {
		writeLog(
			`No previous deployment captured before upload; skipping rollback for ${context.deployed.version}`,
		)
		throw releaseFailure({
			kind: 'no-previous',
			attempted: baseAttempted,
			healthFailure: context.healthFailure,
		})
	}
	const withPrevious: ContextWithPrevious = {
		...context,
		previous: context.previous,
	}
	const attempted = await confirmFailedRevisionServes(
		withPrevious,
		baseAttempted,
	)
	const verifiedContext: VerifiedRollbackContext = {
		...withPrevious,
		attempted,
	}
	const verified = await restoreAndVerifyActive(verifiedContext)
	return verifyRestoredHealth(verifiedContext, verified)
}
