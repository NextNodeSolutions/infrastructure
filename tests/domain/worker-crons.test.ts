import { describe, expect, it } from 'vitest'

import { decodeNextnodeToml } from '../../src/domain/nextnode-toml.ts'
import { resolveWorker } from '../../src/domain/nextnode-worker.ts'
import { NO_RESOURCES } from '../../src/domain/resources.ts'
import {
	bundlingConfig,
	releaseConfig,
} from '../../src/domain/wrangler-config.ts'

import type { DeployEnvironment } from '../../src/domain/environment.ts'
import type { Release } from '../../src/domain/wrangler-config.ts'

const worker = {
	main: 'src/index.ts',
	compatibility_date: '2026-01-15',
}

function releaseFor(
	extra: object,
	environment: DeployEnvironment = 'production',
): Release {
	const file = decodeNextnodeToml({ ...worker, ...extra }, 'nextnode.toml')
	if (file.kind !== 'worker') throw new Error('expected worker')
	const declaration = resolveWorker(file, environment)
	if (!declaration) throw new Error(`expected ${environment} worker`)
	return {
		name: 'app',
		declaration,
		plan: NO_RESOURCES,
		provisioned: {},
		artifact: '/tmp/artifact',
	}
}

const schedules = [
	'*/5 * * * *',
	'0,30 8-17 * * 2-6',
	'0 0 1 * *',
	'10 0 * * *',
	'15 0 * * *',
]

describe('Worker cron triggers', () => {
	it.each<DeployEnvironment>(['production', 'dev'])(
		'keeps schedules for the %s release policy only',
		environment => {
			const release = releaseFor(
				{
					triggers: { crons: [...schedules] },
					environments: { dev: {} },
				},
				environment,
			)
			expect(release.declaration.crons).toEqual(schedules)
			expect(releaseConfig(release)).not.toHaveProperty('triggers')
			expect(
				bundlingConfig('app', release.declaration, 'src/index.ts'),
			).not.toHaveProperty('triggers')
		},
	)

	it.each([{}, { triggers: {} }])(
		'leaves omitted schedules unmanaged (%j)',
		extra => {
			const release = releaseFor(extra)
			expect(release.declaration.crons).toBeUndefined()
			expect(releaseConfig(release)).not.toHaveProperty('triggers')
		},
	)

	it('preserves an explicit clear without adding Wrangler triggers', () => {
		const release = releaseFor({ triggers: { crons: [] } })
		expect(release.declaration.crons).toEqual([])
		expect(releaseConfig(release)).not.toHaveProperty('triggers')
	})

	it.each([
		{
			extra: { triggers: { enabled: true } },
			message: /triggers does not take enabled/,
		},
		{
			extra: { deploy: { cron: '*/5 * * * *' } },
			message: /deploy does not take cron.*health/,
		},
		{
			extra: { triggers: { crons: '*/5 * * * *' } },
			message: /crons must be a list/,
		},
		{
			extra: { triggers: { crons: [1] } },
			message: /triggers\.crons must list strings/,
		},
		{
			extra: { triggers: { crons: ['*/5 * * * *', '*/5 * * * *'] } },
			message: /duplicate schedules/,
		},
		{
			extra: { triggers: { crons: ['*/5 * * * *', '*/5  * * * *'] } },
			message: /duplicate schedules/,
		},
		{
			extra: { triggers: { crons: [...schedules, '20 0 * * *'] } },
			message: /at most 5 schedules/,
		},
	])('refuses invalid trigger declarations (%j)', ({ extra, message }) => {
		expect(() =>
			decodeNextnodeToml({ ...worker, ...extra }, 'nextnode.toml'),
		).toThrow(message)
	})

	it.each([
		'',
		' ',
		'* * * *',
		'* * * * * *',
		'0 0 * * MON',
		'*/ * * * *',
		'*/0 * * * *',
		'* * *\n* *',
		'* * * * *\r\n',
	])('refuses malformed cron %j', cron => {
		expect(() =>
			decodeNextnodeToml(
				{ ...worker, triggers: { crons: [cron] } },
				'nextnode.toml',
			),
		).toThrow(/triggers\.crons\[0\] must be a single-line cron expression/)
	})

	it.each([{}, { crons: [] }, { crons: ['*/5 * * * *'] }])(
		'refuses [triggers] on a static-only Worker (%j)',
		triggers => {
			expect(() =>
				decodeNextnodeToml(
					{
						compatibility_date: worker.compatibility_date,
						assets: { directory: 'dist' },
						triggers,
					},
					'nextnode.toml',
				),
			).toThrow(/\[triggers\] requires main/)
		},
	)
})
