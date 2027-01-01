import { short } from './deploy-selection.ts'
import { markdownCellText } from './markdown-table.ts'
import { causeOf } from './refusal.ts'
import { formatDistributionPlain, formatRevision } from './release-policy.ts'

import type { Fact } from './deploy-summary.ts'
import type {
	AttemptedRelease,
	HealthFailure,
	ReleaseIssue,
	RollbackOutcome,
	ServingRevision,
} from './release-policy.ts'

export class ReleaseFailure extends Error {
	readonly outcome: RollbackOutcome
	readonly facts: readonly Fact[]
	readonly next: string

	constructor(
		message: string,
		outcome: RollbackOutcome,
		facts: readonly Fact[],
		next: string,
	) {
		super(message)
		this.name = 'ReleaseFailure'
		this.outcome = outcome
		this.facts = facts
		this.next = next
	}
}

export class WorkerTagFailure extends Error {
	readonly facts: readonly Fact[]
	readonly next =
		'Verify the active Cloudflare deployment and repository ownership tag before retrying. GitHub keeps the last successful deployment as its baseline.'

	constructor(facts: readonly Fact[], cause: unknown) {
		const reason = causeOf(cause)
		super(
			`Cloudflare Worker release reached health verification, but the ownership tag could not be confirmed: ${reason}`,
			{ cause },
		)
		this.name = 'WorkerTagFailure'
		this.facts = [...facts, ['Ownership tag', markdownCellText(reason)]]
	}
}

type FailureSpec = {
	readonly summary: string
	readonly extraFacts: readonly Fact[]
	readonly next: string
}

function healthFailureSummary(failure: HealthFailure): string {
	return `${failure.lastAnswer} within ${failure.budgetSeconds}s`
}

function healthFailureFact(failure: HealthFailure): string {
	return `\`${failure.url}\` did not answer below 400 within ${failure.budgetSeconds}s (last answer: ${failure.lastAnswer})`
}

function issueFacts(issue: ReleaseIssue): readonly Fact[] {
	if (issue.kind === 'health')
		return [['Health failure', healthFailureFact(issue.failure)]]
	return [
		['Cron schedule failure', markdownCellText(issue.failure.reason)],
		['Cron schedule recovery', markdownCellText(issue.failure.recovery)],
	]
}

function baseFacts(
	attempted: AttemptedRelease,
	issue: ReleaseIssue,
): readonly Fact[] {
	const deployment: readonly Fact[] = attempted.deploymentId
		? [['Attempted deployment', `\`${attempted.deploymentId}\``]]
		: []
	return [
		['Address', attempted.url],
		['Commit', `\`${short(attempted.commit)}\``],
		['Attempted version', `\`${attempted.version}\``],
		...deployment,
		...issueFacts(issue),
	]
}

function observedFact(observed: ServingRevision | undefined): Fact {
	return [
		'Observed active deployment',
		observed ? formatRevision(observed) : 'none',
	]
}

function noPreviousSpec(): FailureSpec {
	return {
		summary: 'no previous version exists to restore (first deployment)',
		extraFacts: [
			['Previous deployment', 'none (first deployment)'],
			[
				'Rollback',
				'Not possible: first deployment without a previous version',
			],
		],
		next: 'This was the first deployment with no previous version to restore, so the uploaded version remains deployed. Fix the cause and merge the fix.',
	}
}

function schedulesUnverifiedSpec(
	previous: ServingRevision | undefined,
): FailureSpec {
	return {
		summary:
			'automatic version rollback skipped because cron schedules could not be verified against the captured state',
		extraFacts: [
			[
				'Previous deployment',
				previous ? formatRevision(previous) : 'none (first deployment)',
			],
			[
				'Rollback',
				'Skipped: cron schedule state could not be confirmed safe for restore',
			],
		],
		next: 'Inspect the active Cloudflare deployment and its cron schedules before deciding whether to restore either. GitHub keeps the last successful deployment as its baseline.',
	}
}

function driftedSpec(
	outcome: Extract<RollbackOutcome, { kind: 'drifted' }>,
): FailureSpec {
	return {
		summary: `rollback aborted because active deployment no longer serves ${outcome.attempted.version}`,
		extraFacts: [
			['Previous deployment', formatRevision(outcome.previous)],
			observedFact(outcome.observed),
			[
				'Rollback',
				'Aborted: active deployment no longer matches the failed upload',
			],
		],
		next: 'Rollback was skipped so a concurrent or manual change would not be overwritten. Inspect Cloudflare, then merge a fix.',
	}
}

function restoreFailedSpec(
	outcome: Extract<RollbackOutcome, { kind: 'restore-failed' }>,
): FailureSpec {
	return {
		summary: `rollback to ${formatDistributionPlain(outcome.previous.distribution)} failed: ${outcome.restoreError}`,
		extraFacts: [
			['Previous deployment', formatRevision(outcome.previous)],
			['Rollback', `Failed: ${outcome.restoreError}`],
		],
		next: 'Automatic rollback could not restore the previous version. Inspect Cloudflare and restore manually if needed, then merge a fix.',
	}
}

function restoreUnverifiedSpec(
	outcome: Extract<RollbackOutcome, { kind: 'restore-unverified' }>,
): FailureSpec {
	return {
		summary: `rollback deployment ${outcome.restoredId} could not be verified as active`,
		extraFacts: [
			['Previous deployment', formatRevision(outcome.previous)],
			['Requested rollback deployment', `\`${outcome.restoredId}\``],
			observedFact(outcome.observed),
			[
				'Rollback',
				'Unverified: active deployment did not match restored revision',
			],
		],
		next: 'Automatic rollback was requested, but Cloudflare did not confirm the expected active revision and traffic distribution. Inspect Cloudflare immediately, then merge a fix.',
	}
}

function restoredHealthUnavailableSpec(
	outcome: Extract<RollbackOutcome, { kind: 'restored-health-unavailable' }>,
): FailureSpec {
	return {
		summary: `restored deployment ${outcome.restored.id}, but its health check could not run: ${outcome.reason}`,
		extraFacts: [
			['Previous deployment', formatRevision(outcome.previous)],
			['Restored deployment', formatRevision(outcome.restored)],
			['Rollback', 'Restored in Cloudflare, health unverified'],
			['Restored health', outcome.reason],
		],
		next: 'Verify the restored Worker on its declared health path and inspect any applied D1 migrations before merging a fix.',
	}
}

function restoredUnhealthySpec(
	outcome: Extract<RollbackOutcome, { kind: 'restored-unhealthy' }>,
): FailureSpec {
	return {
		summary: `restored ${formatDistributionPlain(outcome.restored.distribution)} (deployment ${outcome.restored.id}), but post-rollback health check failed (${healthFailureSummary(outcome.recoveryHealthFailure)})`,
		extraFacts: [
			['Previous deployment', formatRevision(outcome.previous)],
			['Restored deployment', formatRevision(outcome.restored)],
			['Rollback', 'Restored in Cloudflare, but health failed'],
			[
				'Restored health',
				healthFailureFact(outcome.recoveryHealthFailure),
			],
		],
		next: 'Cloudflare returned to the previous version and traffic distribution, but the health path did not answer. Applied migrations stay in place and remain unchanged. Inspect Cloudflare and any database changes immediately.',
	}
}

function restoredSpec(
	outcome: Extract<RollbackOutcome, { kind: 'restored' }>,
): FailureSpec {
	return {
		summary: `rolled back to ${formatDistributionPlain(outcome.restored.distribution)} (deployment ${outcome.restored.id}, HTTP ${outcome.restoredStatus})`,
		extraFacts: [
			['Previous deployment', formatRevision(outcome.previous)],
			['Rollback', 'Restored and verified'],
			['Restored deployment', formatRevision(outcome.restored)],
			[
				'Restored health',
				`\`${outcome.restoredHealthUrl}\` answered HTTP ${outcome.restoredStatus}`,
			],
		],
		next: 'Traffic was restored to the previous version and verified healthy. Applied migrations stay in place, the serving version remains retained, and the last deployment that succeeded stays the baseline. Fix the cause and merge the fix.',
	}
}

function specOf(outcome: RollbackOutcome): FailureSpec {
	switch (outcome.kind) {
		case 'no-previous':
			return noPreviousSpec()
		case 'schedules-unverified':
			return schedulesUnverifiedSpec(outcome.previous)
		case 'drifted':
			return driftedSpec(outcome)
		case 'restore-failed':
			return restoreFailedSpec(outcome)
		case 'restore-unverified':
			return restoreUnverifiedSpec(outcome)
		case 'restored-health-unavailable':
			return restoredHealthUnavailableSpec(outcome)
		case 'restored-unhealthy':
			return restoredUnhealthySpec(outcome)
		case 'restored':
			return restoredSpec(outcome)
		default: {
			const unhandled: never = outcome
			throw new Error(`unexpected rollback outcome: ${String(unhandled)}`)
		}
	}
}

export function releaseFailure(outcome: RollbackOutcome): ReleaseFailure {
	const { attempted, issue } = outcome
	const spec = specOf(outcome)
	const failure =
		issue.kind === 'health'
			? `Health check failed for ${attempted.version} (${healthFailureSummary(issue.failure)})`
			: `Cron schedule reconciliation failed for ${attempted.version}: ${issue.failure.reason}`
	return new ReleaseFailure(
		`${failure}; ${spec.summary}`,
		outcome,
		[...baseFacts(attempted, issue), ...spec.extraFacts],
		spec.next,
	)
}
