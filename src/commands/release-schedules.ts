import { causeOf } from '../domain/refusal.ts'

import type { ScheduleFailure } from '../domain/release-policy.ts'

export type ManagedSchedules = {
	readonly desired: readonly string[]
	readonly read: () => Promise<readonly string[] | undefined>
	readonly replace: (crons: readonly string[]) => Promise<void>
}

export type ScheduleSnapshot = {
	readonly target: ManagedSchedules
	readonly previous: readonly string[]
}

type Reconciliation = ScheduleSnapshot & {
	readonly confirmActive: () => Promise<void>
}

export type ScheduleResult =
	| { readonly kind: 'verified'; readonly summary: string }
	| ({ readonly kind: 'rollback-safe' | 'rollback-unsafe' } & ScheduleFailure)

function sameSchedules(
	left: readonly string[],
	right: readonly string[],
): boolean {
	if (left.length !== right.length) return false
	const sortedRight = right.toSorted()
	return left.toSorted().every((cron, index) => cron === sortedRight[index])
}

async function readExisting(
	target: ManagedSchedules,
): Promise<readonly string[]> {
	const observed = await target.read()
	if (!observed) throw new Error('Cloudflare no longer reports the Worker')
	return observed
}

export async function captureSchedules(
	target: ManagedSchedules,
	hasPreviousDeployment: boolean,
): Promise<ScheduleSnapshot> {
	try {
		const previous = hasPreviousDeployment
			? await readExisting(target)
			: ((await target.read()) ?? [])
		return { target, previous }
	} catch (error: unknown) {
		throw new Error(
			`Could not capture cron schedules before upload: ${causeOf(error)}`,
			{ cause: error },
		)
	}
}

function expectSchedules(
	observed: readonly string[],
	expected: readonly string[],
): void {
	if (sameSchedules(observed, expected)) return
	throw new Error(
		`expected cron schedules ${JSON.stringify(expected)}, observed ${JSON.stringify(observed)}`,
	)
}

async function verifySchedules(
	{ target, confirmActive }: Reconciliation,
	expected: readonly string[],
): Promise<void> {
	expectSchedules(await readExisting(target), expected)
	await confirmActive()
}

async function restoreSchedules(input: Reconciliation): Promise<string> {
	const { target, previous } = input
	let writeFailure: string | undefined
	try {
		await target.replace(previous)
	} catch (error: unknown) {
		writeFailure = `Schedule restore request failed: ${causeOf(error)}`
	}
	try {
		await verifySchedules(input, previous)
	} catch (error: unknown) {
		const failure = `Could not verify previous cron schedules: ${causeOf(error)}`
		throw new Error(
			writeFailure ? `${writeFailure}. ${failure}` : failure,
			{ cause: error },
		)
	}
	return writeFailure
		? `${writeFailure}. Read-back verified previous cron schedules.`
		: 'Restored and verified previous cron schedules.'
}

async function recoverSchedules(
	input: Reconciliation,
	reason: string,
): Promise<ScheduleResult> {
	const { target, previous, confirmActive } = input
	try {
		const observed = await readExisting(target)
		await confirmActive()
		if (sameSchedules(observed, previous)) {
			return {
				kind: 'rollback-safe',
				reason,
				recovery: 'Read-back verified previous cron schedules.',
			}
		}
		// Only a list matching this attempt's write can be compensated safely.
		expectSchedules(observed, target.desired)
		return {
			kind: 'rollback-safe',
			reason,
			recovery: await restoreSchedules(input),
		}
	} catch (error: unknown) {
		return { kind: 'rollback-unsafe', reason, recovery: causeOf(error) }
	}
}

export async function reconcileSchedules(
	input: Reconciliation,
): Promise<ScheduleResult> {
	const { target, previous, confirmActive } = input
	const desired = JSON.stringify(target.desired)
	try {
		const observed = await readExisting(target)
		await confirmActive()
		if (sameSchedules(observed, target.desired)) {
			return { kind: 'verified', summary: `Already current: ${desired}` }
		}
		expectSchedules(observed, previous)
	} catch (error: unknown) {
		return {
			kind: 'rollback-unsafe',
			reason: causeOf(error),
			recovery: 'Stopped before writing cron schedules.',
		}
	}
	try {
		await target.replace(target.desired)
		await verifySchedules(input, target.desired)
		return {
			kind: 'verified',
			summary: target.desired.length
				? `Replaced and verified: ${desired}`
				: 'Cleared and verified',
		}
	} catch (error: unknown) {
		return recoverSchedules(input, causeOf(error))
	}
}
