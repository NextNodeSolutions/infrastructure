import { decoder } from './decode.ts'
import { APP_VAULT_BROKER } from './platform.ts'

const { service } = APP_VAULT_BROKER
const decode = decoder(message => new Error(`${service}: ${message}`))

// Validates the broker reply strictly: every requested secret must arrive as a
// string and unexpected extra secret keys are refused.
export function decodeAppVaultBrokerSecrets(
	payload: unknown,
	requestedNames: readonly string[],
): Readonly<Record<string, string>> {
	const root = decode.record(payload, 'the reply')
	const secrets = decode.stringRecord(root.secrets, 'secrets')
	decode.onlyKeys(secrets, requestedNames, 'secrets')
	const missing = requestedNames.filter(name => !Object.hasOwn(secrets, name))
	if (missing.length) {
		throw new Error(
			`${service} is missing required secrets: ${missing.join(', ')}`,
		)
	}
	return secrets
}
