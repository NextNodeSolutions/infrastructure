import { inGroup, writeLog } from '../adapters/github.ts'
import { causeOf } from '../domain/refusal.ts'
import {
	formatRevisionPlain,
	matchesAttempted,
	sameDistribution,
	servesUploadedVersion,
} from '../domain/release-policy.ts'

import type {
	AttemptedRelease,
	ServingRevision,
} from '../domain/release-policy.ts'

export type ReadActiveDeployment = () => Promise<ServingRevision | undefined>

export async function captureServing(
	currentServing: ReadActiveDeployment,
): Promise<ServingRevision | undefined> {
	return inGroup('Capture active revision', async () => {
		const serving = await currentServing()
		writeLog(
			serving
				? `Active deployment before upload: ${formatRevisionPlain(serving)}`
				: 'No active deployment before upload (first deployment)',
		)
		return serving
	})
}

export async function readUploadedDeployment(
	currentServing: ReadActiveDeployment,
	version: string,
): Promise<string | undefined> {
	try {
		const active = await currentServing()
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

function matchesPrevious(
	active: ServingRevision | undefined,
	previous: ServingRevision | undefined,
): boolean {
	if (!active || !previous) return active === previous
	return (
		active.id === previous.id &&
		sameDistribution(active.distribution, previous.distribution)
	)
}

export async function pinUploadedDeployment(
	currentServing: ReadActiveDeployment,
	version: string,
	previous: ServingRevision | undefined,
): Promise<string> {
	let active: ServingRevision | undefined
	try {
		active = await currentServing()
	} catch (error: unknown) {
		writeLog(
			`Retrying active deployment lookup after upload: ${causeOf(error)}`,
		)
		return requireUploadedDeployment(await currentServing(), version)
	}
	if (matchesPrevious(active, previous)) {
		writeLog(
			'Retrying active deployment lookup because it still matches the pre-upload snapshot',
		)
		active = await currentServing()
	}
	return requireUploadedDeployment(active, version)
}

function requireUploadedDeployment(
	active: ServingRevision | undefined,
	version: string,
): string {
	if (active && servesUploadedVersion(active, version)) {
		writeLog(
			`Active deployment after upload: ${formatRevisionPlain(active)}`,
		)
		return active.id
	}
	const observed = active ? formatRevisionPlain(active) : 'none'
	throw new Error(
		`Could not pin deployment after upload: active deployment (${observed}) does not match uploaded version ${version}`,
	)
}

export async function confirmUploadedServes(
	currentServing: ReadActiveDeployment,
	attempted: AttemptedRelease,
): Promise<string> {
	const active = await currentServing()
	if (active && matchesAttempted(active, attempted)) {
		writeLog(
			`Verified active deployment after release: ${formatRevisionPlain(active)}`,
		)
		return active.id
	}
	const observed = active ? formatRevisionPlain(active) : 'none'
	throw new Error(
		`Refusing to mark release healthy: active deployment (${observed}) does not match uploaded version ${attempted.version}`,
	)
}
