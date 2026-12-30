import { describe, expect, it } from 'vitest'

import { decodeAppVaultBrokerSecrets } from '../../src/domain/app-vault.ts'
import {
	APP_VAULT_BROKER,
	appVaultBrokerEndpoint,
} from '../../src/domain/platform.ts'

const runningTailnet = {
	backendState: 'Running',
	magicDnsEnabled: true,
	magicDnsSuffix: 'example.ts.net',
	peerHostnames: ['other.example.ts.net', 'ops.example.ts.net'],
}

const brokerEndpoint = {
	hostname: 'ops.example.ts.net',
	url: 'https://ops.example.ts.net:8443/v1/secrets',
}

describe('App-Vault Broker endpoint', () => {
	it('pins the host label, HTTPS port, path, and token audience', () => {
		expect(APP_VAULT_BROKER).toMatchObject({
			hostLabel: 'ops',
			port: 8443,
			path: '/v1/secrets',
			audience: 'nextnode-app-vault-broker',
		})
	})

	it('returns the pinned endpoint for a live ops peer on the connected tailnet', () => {
		expect(appVaultBrokerEndpoint(runningTailnet)).toStrictEqual(
			brokerEndpoint,
		)
	})

	it.each([
		{ description: 'a single-character label', label: 'a' },
		{ description: 'a two-character label', label: 'a1' },
		{
			description: 'a digit-bounded hyphenated label',
			label: '1-tailnet-2',
		},
		{ description: 'a 63-character label', label: 'a'.repeat(63) },
	])('accepts a valid tailnet suffix with $description', ({ label }) => {
		const suffix = `${label}.ts.net`
		const hostname = `ops.${suffix}`

		expect(
			appVaultBrokerEndpoint({
				...runningTailnet,
				magicDnsSuffix: suffix,
				peerHostnames: [hostname],
			}),
		).toStrictEqual({
			hostname,
			url: `https://${hostname}:8443/v1/secrets`,
		})
	})

	it('normalizes case and a single trailing dot on the suffix and peer hostname', () => {
		expect(
			appVaultBrokerEndpoint({
				...runningTailnet,
				magicDnsSuffix: 'EXAMPLE.TS.NET.',
				peerHostnames: ['ops.example.ts.net'],
			}),
		).toStrictEqual(brokerEndpoint)

		expect(
			appVaultBrokerEndpoint({
				...runningTailnet,
				magicDnsSuffix: 'example.ts.net',
				peerHostnames: ['OPS.EXAMPLE.TS.NET.'],
			}),
		).toStrictEqual(brokerEndpoint)
	})

	it('refuses when the tailnet is not running', () => {
		expect(() =>
			appVaultBrokerEndpoint({
				...runningTailnet,
				backendState: 'Stopped',
			}),
		).toThrow(/running/i)
	})

	it.each([
		{ reason: 'MagicDNS is disabled', status: { magicDnsEnabled: false } },
		{
			reason: 'the MagicDNS suffix is empty',
			status: { magicDnsSuffix: '' },
		},
		{
			reason: 'the MagicDNS suffix is only a dot',
			status: { magicDnsSuffix: '.' },
		},
	])('refuses when $reason', ({ status }) => {
		expect(() =>
			appVaultBrokerEndpoint({ ...runningTailnet, ...status }),
		).toThrow(/MagicDNS must be enabled/i)
	})

	it.each([
		{
			reason: 'the MagicDNS suffix contains an invalid DNS label',
			status: {
				magicDnsSuffix: 'bad label.ts.net',
				peerHostnames: ['ops.bad label.ts.net'],
			},
		},
		{
			reason: 'the MagicDNS suffix has a leading hyphen',
			status: {
				magicDnsSuffix: '-example.ts.net',
				peerHostnames: ['ops.-example.ts.net'],
			},
		},
		{
			reason: 'the MagicDNS suffix has a trailing hyphen',
			status: {
				magicDnsSuffix: 'example-.ts.net',
				peerHostnames: ['ops.example-.ts.net'],
			},
		},
		{
			reason: 'the MagicDNS suffix label exceeds 63 characters',
			status: {
				magicDnsSuffix: `${'a'.repeat(64)}.ts.net`,
				peerHostnames: [`ops.${'a'.repeat(64)}.ts.net`],
			},
		},
		{
			reason: 'the MagicDNS suffix has an extra subdomain level',
			status: {
				magicDnsSuffix: 'sub.example.ts.net',
				peerHostnames: ['ops.sub.example.ts.net'],
			},
		},
		{
			reason: 'the MagicDNS suffix is outside ts.net',
			status: {
				magicDnsSuffix: 'example.net',
				peerHostnames: ['ops.example.net'],
			},
		},
		{
			reason: 'the MagicDNS suffix mimics ts.net without a dot',
			status: {
				magicDnsSuffix: 'example.tsXnet',
				peerHostnames: ['ops.example.tsXnet'],
			},
		},
		{
			reason: 'the MagicDNS suffix has trailing content after ts.net',
			status: {
				magicDnsSuffix: 'example.ts.net.evil',
				peerHostnames: ['ops.example.ts.net.evil'],
			},
		},
		{
			reason: 'the MagicDNS suffix has multiple trailing dots',
			status: {
				magicDnsSuffix: 'example.ts.net..',
				peerHostnames: ['ops.example.ts.net'],
			},
		},
		{
			reason: 'no peer is connected',
			status: { peerHostnames: [] },
		},
		{
			reason: 'ops.<suffix> is absent and only similar peer names exist',
			status: {
				peerHostnames: [
					'other.example.ts.net',
					'ops.different.ts.net',
					'not-ops.example.ts.net',
					'ops.example.ts.net.evil',
					'ops.example.ts.net..',
				],
			},
		},
	])('refuses when $reason', ({ status }) => {
		expect(() =>
			appVaultBrokerEndpoint({ ...runningTailnet, ...status }),
		).toThrow(/application vault broker.*peer/i)
	})
})

describe('App-Vault Broker secret replies', () => {
	it('returns exactly the requested names and preserves their string values', () => {
		const payload = { secrets: { EMPTY: '', API_KEY: '  sample value\n' } }

		expect(
			decodeAppVaultBrokerSecrets(payload, ['API_KEY', 'EMPTY']),
		).toStrictEqual({
			API_KEY: '  sample value\n',
			EMPTY: '',
		})
	})

	it('accepts an empty secrets record for an empty request', () => {
		expect(decodeAppVaultBrokerSecrets({ secrets: {} }, [])).toStrictEqual(
			{},
		)
	})

	it.each([
		{ reason: 'the reply is null', payload: null },
		{ reason: 'the reply is a primitive', payload: 'not an object' },
		{ reason: 'the reply is an array', payload: [] },
		{
			reason: 'the reply is an array carrying a secrets property',
			payload: Object.assign([], {
				secrets: { API_KEY: 'sample value' },
			}),
		},
	])('refuses when $reason', ({ payload }) => {
		expect(() => decodeAppVaultBrokerSecrets(payload, ['API_KEY'])).toThrow(
			/application vault broker.*reply/i,
		)
	})

	it.each([
		{ reason: 'the reply has no secrets field', payload: {} },
		{ reason: 'the secrets field is null', payload: { secrets: null } },
		{
			reason: 'the secrets field is an array',
			payload: { secrets: ['value'] },
		},
	])('refuses when $reason', ({ payload }) => {
		expect(() => decodeAppVaultBrokerSecrets(payload, ['API_KEY'])).toThrow(
			/application vault broker.*secrets/i,
		)
	})

	it.each([
		{
			reason: 'a requested value is a number',
			payload: { secrets: { API_KEY: 42 } },
		},
		{
			reason: 'a requested value is null',
			payload: { secrets: { API_KEY: null } },
		},
		{
			reason: 'a requested value is an object',
			payload: { secrets: { API_KEY: {} } },
		},
	])('refuses when $reason', ({ payload }) => {
		expect(() => decodeAppVaultBrokerSecrets(payload, ['API_KEY'])).toThrow(
			/application vault broker.*API_KEY/i,
		)
	})

	it('refuses when one or more requested secrets are missing', () => {
		expect(() =>
			decodeAppVaultBrokerSecrets(
				{ secrets: { API_KEY: 'sample value' } },
				['API_KEY', 'DB_URL'],
			),
		).toThrow(/application vault broker.*missing.*DB_URL/i)

		expect(() =>
			decodeAppVaultBrokerSecrets({ secrets: {} }, ['API_KEY', 'DB_URL']),
		).toThrow(/application vault broker.*API_KEY.*DB_URL/i)
	})

	it('refuses inherited prototype properties instead of own secrets', () => {
		const inherited: Record<string, unknown> = {}
		Object.setPrototypeOf(inherited, { API_KEY: 'inherited' })

		expect(() =>
			decodeAppVaultBrokerSecrets({ secrets: inherited }, ['API_KEY']),
		).toThrow(/missing.*API_KEY/i)

		expect(() =>
			decodeAppVaultBrokerSecrets({ secrets: {} }, ['toString']),
		).toThrow(/missing.*toString/i)
	})

	it.each([
		{
			reason: 'the reply has an unexpected key alongside the requested key',
			payload: {
				secrets: { API_KEY: 'sample value', EXTRA: 'extra value' },
			},
		},
		{
			reason: 'an unexpected key replaces the requested key',
			payload: { secrets: { EXTRA: 'extra value' } },
		},
	])('refuses when $reason', ({ payload }) => {
		expect(() => decodeAppVaultBrokerSecrets(payload, ['API_KEY'])).toThrow(
			/application vault broker.*EXTRA/i,
		)
	})

	it('refuses an unexpected JSON __proto__ own key alongside valid requested secrets', () => {
		const withRequested: unknown = JSON.parse(
			'{"secrets":{"API_KEY":"sample value","__proto__":"polluted"}}',
		)
		const emptyRequest: unknown = JSON.parse(
			'{"secrets":{"__proto__":"polluted"}}',
		)

		expect(() =>
			decodeAppVaultBrokerSecrets(withRequested, ['API_KEY']),
		).toThrow(/application vault broker.*__proto__/i)
		expect(() => decodeAppVaultBrokerSecrets(emptyRequest, [])).toThrow(
			/application vault broker.*__proto__/i,
		)
	})
})
