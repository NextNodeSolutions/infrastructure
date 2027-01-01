import { writeLog } from '../adapters/github.ts'
import { causeOf } from '../domain/refusal.ts'

import type { ScheduleWrite } from '../adapters/cloudflare.ts'
import type { ScheduleFailure } from '../domain/release-policy.ts'

export type ManagedSchedules = {
	readonly desired: readonly string[]
	readonly read: () => Promise<readonly string[] | undefined>
	readonly replace: (crons: readonly string[]) => Promise<ScheduleWrite>
}

export type ScheduleSnapshot = {
	readonly target: ManagedSchedules
	readonly previous: readonly string[]
}

type Reconciliation = ScheduleSnapshot & {
	readonly confirmActive: () => Promise<void>
}

export type VerifiedSchedules = {
	readonly kind: 'current' | 'replaced'
	readonly crons: readonly string[]
}

export type ScheduleResult =
	| { readonly kind: 'verified'; readonly schedules: VerifiedSchedules }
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

async function readBeforeWrite(
	target: ManagedSchedules,
): Promise<readonly string[]> {
	let observed: readonly string[] | undefined
	try {
		observed = await target.read()
	} catch (error: unknown) {
		writeLog(
			`Retrying cron schedule lookup after a read failure: ${causeOf(error)}`,
		)
		return readExisting(target)
	}
	if (!observed) throw new Error('Cloudflare no longer reports the Worker')
	return observed
}

function unknownWrite(reason: string): ScheduleResult {
	return {
		kind: 'rollback-unsafe',
		reason,
		recovery:
			'Cloudflare did not confirm the write outcome. The request may still change cron schedules.',
	}
}

async function recoverSchedules(
	input: Reconciliation,
	reason: string,
	write: 'applied' | 'refused',
): Promise<ScheduleResult> {
	const { target, previous, confirmActive } = input
	try {
		const observed = await readExisting(target)
		await confirmActive()
		if (write === 'refused') {
			expectSchedules(observed, previous)
			return {
				kind: 'rollback-safe',
				reason,
				recovery: 'Read-back verified previous cron schedules.',
			}
		}
		// Only a list matching this attempt's acknowledged write can be compensated.
		expectSchedules(observed, target.desired)
		const restored = await target.replace(previous)
		if (restored.kind === 'unknown') {
			return {
				kind: 'rollback-unsafe',
				reason,
				recovery: `Schedule restore request failed: ${restored.reason}. The request may still change cron schedules.`,
			}
		}
		if (restored.kind === 'refused') throw new Error(restored.reason)
		await verifySchedules(input, previous)
		return {
			kind: 'rollback-safe',
			reason,
			recovery: 'Restored and verified previous cron schedules.',
		}
	} catch (error: unknown) {
		return { kind: 'rollback-unsafe', reason, recovery: causeOf(error) }
	}
}

export async function reconcileSchedules(
	input: Reconciliation,
): Promise<ScheduleResult> {
	const { target, previous, confirmActive } = input
	try {
		const observed = await readBeforeWrite(target)
		await confirmActive()
		if (sameSchedules(observed, target.desired)) {
			return {
				kind: 'verified',
				schedules: { kind: 'current', crons: target.desired },
			}
		}
		expectSchedules(observed, previous)
	} catch (error: unknown) {
		return {
			kind: 'rollback-unsafe',
			reason: causeOf(error),
			recovery: 'Stopped before writing cron schedules.',
		}
	}
	const replaced = await target.replace(target.desired)
	if (replaced.kind === 'unknown') return unknownWrite(replaced.reason)
	if (replaced.kind === 'refused')
		return recoverSchedules(input, replaced.reason, replaced.kind)
	try {
		await verifySchedules(input, target.desired)
		return {
			kind: 'verified',
			schedules: { kind: 'replaced', crons: target.desired },
		}
	} catch (error: unknown) {
		return recoverSchedules(input, causeOf(error), replaced.kind)
	}
}
