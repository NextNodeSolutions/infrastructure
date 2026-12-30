import { describe, expect, it } from 'vitest'

import { decodeVaultSecret } from '../../src/domain/vault-secret.ts'

const SECRET_VALUE = 'unit-only-secret-value'
const requested = {
	name: 'SESSION_KEY',
	environment: 'staging',
	project: 'app-project',
}
const reply = {
	secretKey: 'SESSION_KEY',
	environment: 'staging',
	workspace: 'app-project',
	type: 'shared',
	secretValueHidden: false,
	secretValue: SECRET_VALUE,
}

function refusalOf(payload: unknown): Error {
	try {
		decodeVaultSecret(payload, requested)
	} catch (failure: unknown) {
		if (failure instanceof Error) return failure
		throw failure
	}
	throw new Error('The reply was accepted')
}

function without(field: keyof typeof reply): Record<string, unknown> {
	return Object.fromEntries(
		Object.entries(reply).filter(([key]) => key !== field),
	)
}

describe('vault secret reply', () => {
	it('returns the value of the requested shared secret', () => {
		expect(decodeVaultSecret(reply, requested)).toBe(
			'unit-only-secret-value',
		)
	})

	it.each([
		['a secret reference', '${prod.SESSION_KEY}'],
		['surrounding whitespace and line breaks', ' first\nsecond \n'],
		['an empty value', ''],
	])('returns %s literally', (_, secretValue) => {
		expect(decodeVaultSecret({ ...reply, secretValue }, requested)).toBe(
			secretValue,
		)
	})

	it('accepts the metadata the vault adds to a secret', () => {
		expect(
			decodeVaultSecret(
				{ ...reply, id: 'secret-id', version: 3, tags: [] },
				requested,
			),
		).toBe('unit-only-secret-value')
	})

	it.each([
		['secretKey', 'OTHER_KEY'],
		['secretKey', 'session_key'],
		['environment', 'prod'],
		['workspace', 'platform-project'],
		['type', 'personal'],
	])('refuses a reply whose %s is %s', (field, answered) => {
		const { message } = refusalOf({ ...reply, [field]: answered })
		expect(message).toContain('SESSION_KEY')
		expect(message).toContain(`${field} is not the requested one`)
		expect(message).not.toContain(SECRET_VALUE)
	})

	it.each([
		'secretKey',
		'environment',
		'workspace',
		'type',
		'secretValueHidden',
		'secretValue',
	] as const)('refuses a reply without %s', field => {
		const { message } = refusalOf(without(field))
		expect(message).toContain('SESSION_KEY')
		expect(message).toContain(`${field} is missing`)
		expect(message).not.toContain(SECRET_VALUE)
	})

	it.each([
		['secretKey', ['SESSION_KEY']],
		['environment', null],
		['workspace', 42],
		['type', { name: 'shared' }],
		['secretValueHidden', 'false'],
		['secretValueHidden', null],
	])('refuses a reply whose %s is malformed as %j', (field, malformed) => {
		const { message } = refusalOf({ ...reply, [field]: malformed })
		expect(message).toContain(`${field} must be`)
		expect(message).not.toContain(SECRET_VALUE)
	})

	it('refuses a value hidden from the identity', () => {
		const { message } = refusalOf({ ...reply, secretValueHidden: true })
		expect(message).toMatch(/SESSION_KEY.*hidden/)
		expect(message).not.toContain(SECRET_VALUE)
	})

	it.each([
		['a number', 8_675_309, '8675309'],
		['a list', [SECRET_VALUE], SECRET_VALUE],
		['an object', { nested: SECRET_VALUE }, SECRET_VALUE],
		['null', null, 'null'],
	])('refuses %s as the value without echoing it', (_, secretValue, echo) => {
		const { message } = refusalOf({ ...reply, secretValue })
		expect(message).toContain('secretValue must be a string')
		expect(message).not.toContain(echo)
	})

	it.each([
		['nothing', undefined],
		['null', null],
		['a bare string', SECRET_VALUE],
		['a list of secrets', [reply]],
	])('refuses %s in place of a secret', (_, payload) => {
		const { message } = refusalOf(payload)
		expect(message).toContain('SESSION_KEY')
		expect(message).toContain('secret must be a JSON object')
		expect(message).not.toContain(SECRET_VALUE)
	})
})
