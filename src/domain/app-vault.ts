import { decoder } from './decode.ts'

const SERVICE = 'The application vault broker'
const decode = decoder(message => new Error(`${SERVICE}: ${message}`))

// Validates the broker reply strictly: every requested secret must arrive as a
// string and unexpected extra secret keys are refused.
export function decodeAppVaultBrokerSecrets(
	payload: unknown,
	requestedNames: readonly string[],
): Readonly<Record<string, string>> {
	const root = decode.record(payload, 'the reply')
	if (!('secrets' in root)) throw new Error(`${SERVICE}: secrets is missing`)
	const returned = new Map(
		Object.entries(decode.stringRecord(root.secrets, 'secrets')),
	)
	const requested = [...new Set(requestedNames)]
	const expected = new Set(requested)
	const unexpected = [...returned.keys()].filter(key => !expected.has(key))
	if (unexpected.length) {
		throw new Error(
			`${SERVICE} returned unexpected secrets: ${unexpected.join(', ')}`,
		)
	}
	const missing: string[] = []
	const entries: (readonly [string, string])[] = []
	for (const name of requested) {
		const secret = returned.get(name)
		if (typeof secret === 'string') entries.push([name, secret])
		else missing.push(name)
	}
	if (missing.length) {
		throw new Error(
			`${SERVICE} is missing required secrets: ${missing.join(', ')}`,
		)
	}
	return Object.fromEntries(entries)
}
