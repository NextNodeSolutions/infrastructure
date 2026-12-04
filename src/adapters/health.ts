import { setTimeout as pause } from 'node:timers/promises'

import { MS_PER_SECOND } from '../domain/release-policy.ts'

import type { HealthResult } from '../domain/release-policy.ts'

const REQUEST_TIMEOUT_MS = 10_000
const MIN_PROBE_TIMEOUT_MS = 1000
const DEFAULT_POLL_EVERY_MS = 3000
const FIRST_CLIENT_ERROR = 400

export type HealthCheckOptions = {
	readonly budgetMs: number
	readonly confirmations: number
	readonly everyMs?: number
}

type Answered = { readonly status: number }
type Answer = Answered | { readonly failure: string }

type PollState = {
	readonly url: string
	readonly deadline: number
	readonly everyMs: number
	readonly confirmations: number
	readonly consecutive: number
	readonly lastAnswer: Answer | undefined
}

async function ask(url: string, timeoutMs: number): Promise<Answer> {
	try {
		const response = await fetch(url, {
			headers: { 'cache-control': 'no-cache' },
			redirect: 'manual',
			signal: AbortSignal.timeout(timeoutMs),
		})
		await response.body?.cancel()
		return { status: response.status }
	} catch (failure: unknown) {
		return {
			failure: failure instanceof Error ? failure.message : 'no answer',
		}
	}
}

function healthyOf(answer: Answer): Answered | undefined {
	if (!('status' in answer) || answer.status >= FIRST_CLIENT_ERROR)
		return undefined
	return answer
}

function describe(answer: Answer | undefined): string {
	if (!answer) return 'no answer'
	return 'status' in answer ? `HTTP ${answer.status}` : answer.failure
}

function nextDelayMs(remainingMs: number, everyMs: number): number {
	return Math.min(everyMs, Math.max(0, remainingMs - MIN_PROBE_TIMEOUT_MS))
}

function probeTimeoutMs(remainingMs: number): number {
	return Math.min(
		REQUEST_TIMEOUT_MS,
		Math.max(MIN_PROBE_TIMEOUT_MS, remainingMs),
	)
}

async function pollHealth(
	state: PollState,
	budgetMs: number,
): Promise<HealthResult> {
	const answer = await ask(
		state.url,
		probeTimeoutMs(state.deadline - Date.now()),
	)
	const healthy = healthyOf(answer)
	const consecutive = healthy ? state.consecutive + 1 : 0
	if (healthy && consecutive >= state.confirmations) {
		return { ok: true, status: healthy.status }
	}
	const remainingMs = state.deadline - Date.now()
	if (remainingMs < MIN_PROBE_TIMEOUT_MS) {
		return {
			ok: false,
			failure: {
				url: state.url,
				budgetSeconds: Math.round(budgetMs / MS_PER_SECOND),
				lastAnswer: describe(answer),
			},
		}
	}
	const delayMs = nextDelayMs(remainingMs, state.everyMs)
	if (delayMs > 0) await pause(delayMs)
	return pollHealth({ ...state, consecutive, lastAnswer: answer }, budgetMs)
}

// A deployment is healthy when its health path answers below 400 (redirects included)
// within the configured budget. Requiring consecutive confirmations when replacing an
// existing version avoids passing on stale edge responses during propagation.
export function checkHealth(
	url: string,
	options: HealthCheckOptions,
): Promise<HealthResult> {
	return pollHealth(
		{
			url,
			deadline: Date.now() + options.budgetMs,
			everyMs: options.everyMs ?? DEFAULT_POLL_EVERY_MS,
			confirmations: options.confirmations,
			consecutive: 0,
			lastAnswer: undefined,
		},
		options.budgetMs,
	)
}
