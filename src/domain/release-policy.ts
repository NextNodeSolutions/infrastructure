import { short } from './deploy-selection.ts'

export const HEALTH_BUDGET_MS = 30_000
export const FIRST_ATTACHMENT_HEALTH_BUDGET_MS = 180_000
export const FULL_TRAFFIC_PERCENT = 100
export const MS_PER_SECOND = 1000

const MAX_ROLLBACK_MESSAGE = 120

export type TrafficSlice = {
	readonly version: string
	readonly percentage: number
}

export type TrafficDistribution = readonly [TrafficSlice, ...TrafficSlice[]]

export type ServingRevision = {
	readonly id: string
	readonly distribution: TrafficDistribution
}

export type HealthFailure = {
	readonly url: string
	readonly budgetSeconds: number
	readonly lastAnswer: string
}

export type HealthResult =
	| { readonly ok: true; readonly status: number }
	| { readonly ok: false; readonly failure: HealthFailure }

export type AttemptedRelease = {
	readonly commit: string
	readonly url: string
	readonly healthUrl: string
	readonly version: string
	readonly deploymentId: string | undefined
}

export type ScheduleFailure = {
	readonly reason: string
	readonly recovery: string
}

export type ReleaseIssue =
	| { readonly kind: 'health'; readonly failure: HealthFailure }
	| { readonly kind: 'schedules'; readonly failure: ScheduleFailure }

export type RollbackOutcome = {
	readonly attempted: AttemptedRelease
	readonly issue: ReleaseIssue
} & (
	| { readonly kind: 'no-previous' }
	| {
			readonly kind: 'schedules-unverified'
			readonly previous: ServingRevision | undefined
	  }
	| {
			readonly kind: 'drifted'
			readonly previous: ServingRevision
			readonly observed: ServingRevision | undefined
	  }
	| {
			readonly kind: 'restore-failed'
			readonly previous: ServingRevision
			readonly restoreError: string
	  }
	| {
			readonly kind: 'restore-unverified'
			readonly previous: ServingRevision
			readonly restoredId: string
			readonly observed: ServingRevision | undefined
	  }
	| {
			readonly kind: 'restored-health-unavailable'
			readonly previous: ServingRevision
			readonly restored: ServingRevision
			readonly reason: string
	  }
	| {
			readonly kind: 'restored-unhealthy'
			readonly previous: ServingRevision
			readonly restored: ServingRevision
			readonly recoveryHealthFailure: HealthFailure
	  }
	| {
			readonly kind: 'restored'
			readonly previous: ServingRevision
			readonly restored: ServingRevision
			readonly restoredHealthUrl: string
			readonly restoredStatus: number
	  }
)

export function healthBudgetMs(isFirstHostnameAttachment: boolean): number {
	return isFirstHostnameAttachment
		? FIRST_ATTACHMENT_HEALTH_BUDGET_MS
		: HEALTH_BUDGET_MS
}

function sortedSlices(
	distribution: readonly TrafficSlice[],
): readonly TrafficSlice[] {
	return distribution.toSorted(
		(left, right) =>
			left.version.localeCompare(right.version) ||
			left.percentage - right.percentage,
	)
}

export function sameDistribution(
	left: readonly TrafficSlice[],
	right: readonly TrafficSlice[],
): boolean {
	if (left.length !== right.length) return false
	const sortedLeft = sortedSlices(left)
	const sortedRight = sortedSlices(right)
	return sortedLeft.every((slice, index) => {
		const other = sortedRight[index]
		return (
			other !== undefined &&
			other.version === slice.version &&
			other.percentage === slice.percentage
		)
	})
}

export function servesUploadedVersion(
	serving: ServingRevision,
	version: string,
): boolean {
	return sameDistribution(serving.distribution, [
		{ version, percentage: FULL_TRAFFIC_PERCENT },
	])
}

export function matchesAttempted(
	active: ServingRevision,
	{ version, deploymentId }: AttemptedRelease,
): boolean {
	return (
		servesUploadedVersion(active, version) &&
		(!deploymentId || active.id === deploymentId)
	)
}

function formatDistribution(distribution: readonly TrafficSlice[]): string {
	return distribution
		.map(({ version, percentage }) => `\`${version}\` (${percentage}%)`)
		.join(', ')
}

export function formatDistributionPlain(
	distribution: readonly TrafficSlice[],
): string {
	return distribution
		.map(({ version, percentage }) => `${version} (${percentage}%)`)
		.join(', ')
}

export function formatRevision(revision: ServingRevision): string {
	return `\`${revision.id}\` (${formatDistribution(revision.distribution)})`
}

export function formatRevisionPlain(revision: ServingRevision): string {
	return `${revision.id} (${formatDistributionPlain(revision.distribution)})`
}

export function rollbackMessage(
	commit: string,
	failedVersion: string,
	cause: ReleaseIssue['kind'] = 'health',
): string {
	const step =
		cause === 'health' ? 'health check' : 'cron schedule reconciliation'
	return `Automatic rollback after failed ${step} for ${short(commit)} (${failedVersion})`.slice(
		0,
		MAX_ROLLBACK_MESSAGE,
	)
}
