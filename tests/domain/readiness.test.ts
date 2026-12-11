import { describe, expect, it } from 'vitest'

import {
	decodeMergeNames,
	draftRefusal,
	renderReadiness,
} from '../../src/domain/readiness.ts'

import type { Readiness } from '../../src/domain/readiness.ts'

describe('decodeMergeNames', () => {
	it('accepts single and multi-element arrays of non-empty strings in order', () => {
		expect(decodeMergeNames(['Proofs'], 'MERGE_NAMES')).toEqual(['Proofs'])

		const names = [
			'Integration tests (@nn/api)',
			'End-to-end tests (@nn/web)',
			'Proofs',
		]
		expect(decodeMergeNames(names, 'MERGE_NAMES')).toEqual(names)
	})

	it('rejects non-arrays with an Error mentioning source', () => {
		const nonArrays: readonly unknown[] = [
			null,
			undefined,
			'Proofs',
			42,
			true,
			{},
			{ names: ['Proofs'] },
		]

		for (const candidate of nonArrays) {
			expect(() => decodeMergeNames(candidate, 'MERGE_NAMES')).toThrow(
				Error,
			)
			expect(() => decodeMergeNames(candidate, 'MERGE_NAMES')).toThrow(
				/MERGE_NAMES/,
			)
		}
	})

	it('rejects empty arrays with an Error mentioning source', () => {
		expect(() => decodeMergeNames([], 'MERGE_NAMES')).toThrow(Error)
		expect(() => decodeMergeNames([], 'MERGE_NAMES')).toThrow(/MERGE_NAMES/)
		expect(() => decodeMergeNames([], 'READY_INPUT')).toThrow(/READY_INPUT/)
	})

	it('rejects arrays containing non-string elements with an Error mentioning source', () => {
		const invalidArrays: readonly unknown[] = [
			[42],
			[null],
			[undefined],
			[true],
			[{}],
			[['Proofs']],
			['Proofs', 123],
			['Integration tests (@nn/api)', null],
		]

		for (const candidate of invalidArrays) {
			expect(() => decodeMergeNames(candidate, 'GATE_SOURCE')).toThrow(
				Error,
			)
			expect(() => decodeMergeNames(candidate, 'GATE_SOURCE')).toThrow(
				/GATE_SOURCE/,
			)
		}
	})

	it('rejects arrays containing empty strings with an Error mentioning source', () => {
		const withEmptyStrings: readonly unknown[] = [
			[''],
			['Proofs', ''],
			['', 'Proofs'],
		]

		for (const candidate of withEmptyStrings) {
			expect(() => decodeMergeNames(candidate, 'MERGE_NAMES')).toThrow(
				Error,
			)
			expect(() => decodeMergeNames(candidate, 'MERGE_NAMES')).toThrow(
				/MERGE_NAMES/,
			)
		}
	})
})

describe('draftRefusal', () => {
	it('states the pull request is a draft, lists every deferred check, explains why merge is blocked, and explains how to proceed', () => {
		const single = draftRefusal(['Proofs'])
		expect(single).toMatch(/draft/i)
		expect(single).toContain('Proofs')
		expect(single).toMatch(/did not run/i)
		expect(single).toMatch(/cannot merge|can't merge/i)
		expect(single).toMatch(/ready for review/i)
		expect(single).toMatch(/re-?run/i)
		expect(single).toMatch(/failed jobs/i)
		expect(single).toMatch(/push/i)

		const names = [
			'Integration tests (@nn/api)',
			'End-to-end tests (@nn/web)',
			'Proofs',
		]
		const multiple = draftRefusal(names)
		for (const name of names) {
			expect(multiple).toContain(name)
		}
		expect(multiple).not.toContain(
			'Integration tests (@nn/api)End-to-end tests (@nn/web)',
		)
		expect(multiple).toMatch(/draft/i)
		expect(multiple).toMatch(/did not run/i)
		expect(multiple).toMatch(/cannot merge|can't merge/i)
		expect(multiple).toMatch(/ready for review/i)
		expect(multiple).toMatch(/re-?run/i)
		expect(multiple).toMatch(/failed jobs/i)
		expect(multiple).toMatch(/push/i)
	})
})

describe('renderReadiness', () => {
	it('renders distinct newline-terminated summaries naming all merge checks across all three Readiness states', () => {
		const names = ['Integration tests (@nn/api)', 'Proofs']
		const states: readonly Readiness[] = [
			'draft',
			'ready for review',
			'not a pull request',
		]

		const draftSummary = renderReadiness('draft', names)
		const readySummary = renderReadiness('ready for review', names)
		const nonPrSummary = renderReadiness('not a pull request', names)

		for (const state of states) {
			const summary = renderReadiness(state, names)
			expect(summary.endsWith('\n')).toBe(true)
			for (const name of names) {
				expect(summary).toContain(name)
			}
			expect(summary).not.toContain('Integration tests (@nn/api)Proofs')
		}

		expect(draftSummary).not.toBe(readySummary)
		expect(readySummary).not.toBe(nonPrSummary)
		expect(draftSummary).not.toBe(nonPrSummary)

		expect(draftSummary).toMatch(/draft/i)
		expect(draftSummary).toMatch(/did not run/i)
		expect(draftSummary).toMatch(/ready for review/i)

		expect(readySummary).toMatch(/ready for review/i)
		expect(readySummary).toMatch(/\brun\b/i)
		expect(readySummary).toMatch(/merge/i)
		expect(readySummary).not.toMatch(/draft|did not run|skipped/i)

		expect(nonPrSummary).toMatch(/not a pull request/i)
		expect(nonPrSummary).toMatch(/\brun\b/i)
		expect(nonPrSummary).not.toMatch(/draft|did not run|skipped/i)
	})

	it('includes single check names cleanly for every Readiness state', () => {
		const states: readonly Readiness[] = [
			'draft',
			'ready for review',
			'not a pull request',
		]
		for (const state of states) {
			const summary = renderReadiness(state, ['End-to-end tests'])
			expect(summary.endsWith('\n')).toBe(true)
			expect(summary).toContain('End-to-end tests')
		}
	})
})
