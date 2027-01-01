import { describe, expect, it, vi } from 'vitest'

import { executeDirectRelease } from '../../src/commands/release-policy.ts'
import { renderJobFailure } from '../../src/domain/deploy-summary.ts'

import type { Mock } from 'vitest'
import type {
	DirectReleaseRequest,
	HealthProbe,
} from '../../src/commands/release-policy.ts'
import type { ManagedSchedules } from '../../src/commands/release-schedules.ts'
import type { ServingRevision } from '../../src/domain/release-policy.ts'

const address = 'https://cron-demo.workers.dev'
const previous: ServingRevision = {
	id: 'dep-old',
	distribution: [{ version: 'v1', percentage: 100 }],
}
const candidate: ServingRevision = {
	id: 'dep-new',
	distribution: [{ version: 'v2', percentage: 100 }],
}
const otherDeployment: ServingRevision = { ...candidate, id: 'dep-other' }
const oldCrons = ['0 8 * * *']
const newCrons = ['*/5 * * * *']
const manualCrons = ['15 17 * * *']

const failCandidateHealth: HealthProbe = async url =>
	url.endsWith('/health')
		? {
				ok: false,
				failure: { url, budgetSeconds: 30, lastAnswer: 'HTTP 503' },
			}
		: { ok: true, status: 204 }

type State = {
	active: ServingRevision | undefined
	crons: readonly string[] | undefined
}

type Fixture = {
	readonly request: DirectReleaseRequest
	readonly state: State
	readonly calls: readonly string[]
	readonly read: Mock<ManagedSchedules['read']>
	readonly replace: Mock<ManagedSchedules['replace']>
}

function releaseFixture(
	desired: ManagedSchedules['desired'] | undefined,
	initial: State = { active: previous, crons: oldCrons },
): Fixture {
	const state = { ...initial }
	const calls: string[] = []
	const read = vi.fn<ManagedSchedules['read']>(async () => {
		calls.push('read crons')
		return state.crons
	})
	const replace = vi.fn<ManagedSchedules['replace']>(async crons => {
		calls.push('write crons')
		state.crons = crons
		return { kind: 'applied' }
	})
	return {
		state,
		calls,
		read,
		replace,
		request: {
			commit: 'abcdef012345',
			healthPath: '/health',
			restoredHealthPath: async () => '/previous-health',
			isFirstHostnameAttachment: false,
			checkHealth: async url => {
				calls.push(`health ${new URL(url).pathname}`)
				return { ok: true, status: 204 }
			},
			target: {
				...(desired && { schedules: { desired, read, replace } }),
				currentServing: async () => {
					calls.push(`active ${state.active?.id ?? 'none'}`)
					return state.active
				},
				deploy: async () => {
					calls.push('deploy')
					state.active = candidate
					state.crons ??= []
					return { url: address, version: 'v2' }
				},
				restore: async revision => {
					calls.push(`restore ${revision.id}`)
					state.active = { ...revision, id: 'dep-restored' }
					return state.active.id
				},
			},
		},
	}
}

describe('Worker schedule release lifecycle', () => {
	it('releases an unmanaged Worker without a schedule read or write', async () => {
		const fixture = releaseFixture(undefined)
		await expect(
			executeDirectRelease(fixture.request),
		).resolves.toMatchObject({
			deploymentId: 'dep-new',
			schedules: undefined,
		})
		expect(fixture.calls).toEqual([
			'active dep-old',
			'deploy',
			'active dep-new',
			'health /health',
			'active dep-new',
		])
		expect(fixture.state.crons).toEqual(oldCrons)
	})

	it.each([{ desired: newCrons }, { desired: [] }])(
		'replaces schedules with $desired after health and active-version checks',
		async ({ desired }) => {
			const fixture = releaseFixture(desired)
			await expect(
				executeDirectRelease(fixture.request),
			).resolves.toMatchObject({
				schedules: { kind: 'replaced', crons: desired },
			})
			expect(fixture.replace.mock.calls).toEqual([[desired]])
			expect(fixture.state.crons).toEqual(desired)
			expect(fixture.calls).toEqual([
				'active dep-old',
				'read crons',
				'deploy',
				'active dep-new',
				'health /health',
				'active dep-new',
				'read crons',
				'active dep-new',
				'write crons',
				'read crons',
				'active dep-new',
			])
		},
	)

	it('skips the write when Cloudflare already reports the requested schedules in another order', async () => {
		const fixture = releaseFixture([...newCrons, ...oldCrons], {
			active: previous,
			crons: [...oldCrons, ...newCrons],
		})
		await expect(
			executeDirectRelease(fixture.request),
		).resolves.toMatchObject({
			schedules: { kind: 'current', crons: [...newCrons, ...oldCrons] },
		})
		expect(fixture.read).toHaveBeenCalledTimes(2)
		expect(fixture.replace).not.toHaveBeenCalled()
	})

	it('sets the first schedules when the Worker is missing before deployment', async () => {
		const fixture = releaseFixture(newCrons, {
			active: undefined,
			crons: undefined,
		})
		await expect(
			executeDirectRelease(fixture.request),
		).resolves.toMatchObject({ previousSummary: 'none (first deployment)' })
		expect(fixture.calls.slice(0, 3)).toEqual([
			'active none',
			'read crons',
			'deploy',
		])
		expect(fixture.replace.mock.calls).toEqual([[newCrons]])
	})

	it('stops before uploading when the schedule snapshot cannot be read', async () => {
		const fixture = releaseFixture(newCrons)
		fixture.read.mockRejectedValueOnce(new Error('permission denied'))
		await expect(executeDirectRelease(fixture.request)).rejects.toThrow(
			'Could not capture cron schedules before upload: permission denied',
		)
		expect(fixture.calls).not.toContain('deploy')
		expect(fixture.state.active).toEqual(previous)
	})

	it('refuses to write when the deployment ID changes during the health check', async () => {
		const fixture = releaseFixture(newCrons)
		await expect(
			executeDirectRelease({
				...fixture.request,
				checkHealth: async () => {
					fixture.state.active = otherDeployment
					return { ok: true, status: 204 }
				},
			}),
		).rejects.toThrow(/active deployment .*dep-other/)
		expect(fixture.read).toHaveBeenCalledTimes(1)
		expect(fixture.replace).not.toHaveBeenCalled()
	})

	it('restores traffic after failed HTTP health without writing schedules', async () => {
		const fixture = releaseFixture(newCrons)
		await expect(
			executeDirectRelease({
				...fixture.request,
				checkHealth: failCandidateHealth,
			}),
		).rejects.toMatchObject({
			outcome: { kind: 'restored', issue: { kind: 'health' } },
		})
		expect(fixture.replace).not.toHaveBeenCalled()
		expect(fixture.read).toHaveBeenCalledTimes(1)
		expect(fixture.state.crons).toEqual(oldCrons)
		expect(fixture.state.active).toEqual({
			...previous,
			id: 'dep-restored',
		})
	})

	it('restores traffic after a refused schedule write when the prior schedules still match', async () => {
		const fixture = releaseFixture(newCrons)
		fixture.replace.mockResolvedValueOnce({
			kind: 'refused',
			reason: 'PUT failed',
		})
		await expect(
			executeDirectRelease(fixture.request),
		).rejects.toMatchObject({
			outcome: { kind: 'restored', issue: { kind: 'schedules' } },
			facts: expect.arrayContaining([
				[
					'Cron schedule recovery',
					'Read-back verified previous cron schedules.',
				],
				['Rollback', 'Restored and verified'],
				['Restored deployment', '`dep-restored` (`v1` (100%))'],
			]),
		})
		expect(fixture.replace.mock.calls).toEqual([[newCrons]])
		expect(fixture.state.crons).toEqual(oldCrons)
		expect(fixture.calls).toContain('restore dep-old')
	})

	it('leaves the candidate serving when a timed-out clear can still take effect', async () => {
		const fixture = releaseFixture([])
		const delayed = Promise.withResolvers<void>()
		const finishWrite = async (crons: readonly string[]): Promise<void> => {
			await delayed.promise
			fixture.state.crons = crons
		}
		fixture.replace.mockImplementationOnce(async crons => {
			void finishWrite(crons)
			return { kind: 'unknown', reason: 'schedule PUT response lost' }
		})
		const release = executeDirectRelease(fixture.request)
		await expect(release).rejects.toMatchObject({
			outcome: {
				kind: 'schedules-unverified',
				issue: { kind: 'schedules' },
			},
		})
		await release.catch((failure: unknown) => {
			const summary = renderJobFailure('release', 'cron-demo', failure)
			expect(summary).toContain('schedule PUT response lost')
			expect(summary).toContain('may still change cron schedules')
		})
		expect(fixture.state.crons).toEqual(oldCrons)
		delayed.resolve()
		await delayed.promise
		expect(fixture.state.crons).toEqual([])
		expect(fixture.state.active).toEqual(candidate)
		expect(fixture.replace.mock.calls).toEqual([[[]]])
		expect(fixture.calls).not.toContain('restore dep-old')
	})

	it('recovers the captured list after the applied write cannot be verified on its first read', async () => {
		const fixture = releaseFixture(newCrons)
		fixture.read
			.mockResolvedValueOnce(oldCrons)
			.mockResolvedValueOnce(oldCrons)
			.mockRejectedValueOnce(new Error('schedule GET timed out'))
		await expect(
			executeDirectRelease(fixture.request),
		).rejects.toMatchObject({
			outcome: { kind: 'restored', issue: { kind: 'schedules' } },
		})
		expect(fixture.replace.mock.calls).toEqual([[newCrons], [oldCrons]])
		expect(fixture.state.crons).toEqual(oldCrons)
	})

	it('skips version rollback when a compensating write leaves an unverified schedule list', async () => {
		const fixture = releaseFixture(newCrons)
		fixture.read
			.mockResolvedValueOnce(oldCrons)
			.mockResolvedValueOnce(oldCrons)
			.mockRejectedValueOnce(new Error('schedule GET timed out'))
		fixture.replace
			.mockImplementationOnce(async crons => {
				fixture.state.crons = crons
				return { kind: 'applied' }
			})
			.mockResolvedValueOnce({
				kind: 'unknown',
				reason: 'restore PUT failed',
			})
		await expect(
			executeDirectRelease(fixture.request),
		).rejects.toMatchObject({
			outcome: {
				kind: 'schedules-unverified',
				issue: {
					failure: {
						recovery: expect.stringContaining('restore PUT failed'),
					},
				},
			},
		})
		expect(fixture.state.active).toEqual(candidate)
		expect(fixture.state.crons).toEqual(newCrons)
		expect(fixture.calls).not.toContain('restore dep-old')
	})

	it('refuses to write when the schedule list changed after capture', async () => {
		const fixture = releaseFixture(newCrons)
		fixture.read.mockImplementationOnce(async () => {
			fixture.state.crons = manualCrons
			return oldCrons
		})
		await expect(
			executeDirectRelease(fixture.request),
		).rejects.toMatchObject({
			outcome: {
				kind: 'schedules-unverified',
				issue: {
					failure: { reason: expect.stringContaining('15 17 * * *') },
				},
			},
		})
		expect(fixture.replace).not.toHaveBeenCalled()
		expect(fixture.state.crons).toEqual(manualCrons)
	})

	it.each(['deployment', 'schedule'])(
		'skips compensation and version rollback on %s drift after a write',
		async drift => {
			const fixture = releaseFixture(newCrons)
			fixture.replace.mockImplementationOnce(async crons => {
				fixture.state.crons = drift === 'schedule' ? manualCrons : crons
				if (drift === 'deployment')
					fixture.state.active = otherDeployment
				return { kind: 'applied' }
			})
			await expect(
				executeDirectRelease(fixture.request),
			).rejects.toMatchObject({
				outcome: { kind: 'schedules-unverified' },
			})
			expect(fixture.replace.mock.calls).toEqual([[newCrons]])
			expect(fixture.calls).not.toContain('restore dep-old')
		},
	)
})
