import { afterEach, describe, expect, it, vi } from 'vitest'

import {
	readWorkerSchedules,
	replaceWorkerSchedules,
} from '../../src/adapters/cloudflare.ts'

import type { MockInstance } from 'vitest'

const account = { id: 'canary-account', token: 'test-token' }
const worker = 'cron-demo-dev'
const endpoint =
	'https://api.cloudflare.com/client/v4/accounts/canary-account/workers/scripts/cron-demo-dev/schedules'

const schedule = '*/5 * * * *'

function mockTransport(): MockInstance<typeof fetch> {
	return vi
		.spyOn(globalThis, 'fetch')
		.mockRejectedValue(
			new Error('Unexpected request in schedule API unit test'),
		)
}

afterEach(() => vi.restoreAllMocks())

describe('Cloudflare Worker schedules API boundary', () => {
	it('reads the scoped list from the provider response', async () => {
		const transport = mockTransport().mockResolvedValueOnce(
			Response.json({
				success: true,
				result: { schedules: [{ cron: schedule }] },
			}),
		)
		await expect(readWorkerSchedules(account, worker)).resolves.toEqual([
			schedule,
		])
		expect(transport).toHaveBeenCalledExactlyOnceWith(
			endpoint,
			expect.objectContaining({ method: 'GET', redirect: 'manual' }),
		)
	})

	it.each([
		{ crons: [schedule], body: '[{"cron":"*/5 * * * *"}]' },
		{ crons: [], body: '[]' },
	])(
		'sends the scoped schedule replacement as JSON $body',
		async ({ crons, body }) => {
			const transport = mockTransport().mockResolvedValueOnce(
				Response.json({ success: true, result: {} }),
			)
			await expect(
				replaceWorkerSchedules(account, worker, crons),
			).resolves.toEqual({ kind: 'applied' })
			expect(transport).toHaveBeenCalledExactlyOnceWith(
				endpoint,
				expect.objectContaining({
					method: 'PUT',
					body,
					redirect: 'manual',
					headers: {
						authorization: 'Bearer test-token',
						'content-type': 'application/json',
					},
				}),
			)
		},
	)

	it('keeps a missing Worker distinct from missing or invalid schedule data', async () => {
		mockTransport()
			.mockResolvedValueOnce(
				Response.json({ errors: [{ code: 10007 }] }, { status: 404 }),
			)
			.mockResolvedValueOnce(Response.json({ success: true, result: {} }))
			.mockResolvedValueOnce(
				Response.json(
					{ errors: [{ code: 10000, message: 'permission denied' }] },
					{ status: 403 },
				),
			)
		await expect(
			readWorkerSchedules(account, worker),
		).resolves.toBeUndefined()
		await expect(readWorkerSchedules(account, worker)).rejects.toThrow(
			'schedules must be a list',
		)
		await expect(readWorkerSchedules(account, worker)).rejects.toThrow(
			'permission denied',
		)
	})
})
