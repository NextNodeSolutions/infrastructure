import { decoder } from './decode.ts'

import type { VaultConfig } from './platform.ts'

export const SHARED_SECRET = 'shared'

type RequestedSecret = Pick<VaultConfig, 'environment' | 'project'> & {
	readonly name: string
}

// Accepts only the shared secret stored under the requested name, environment and
// project, so a value from anywhere else fails the release instead of reaching it.
export function decodeVaultSecret(
	payload: unknown,
	{ name, environment, project }: RequestedSecret,
): string {
	const invalid = (message: string): Error =>
		new Error(`The vault answered ${name} wrongly: ${message}`)
	const decode = decoder(invalid)
	const secret = decode.record(payload, 'secret')
	const expected = {
		secretKey: name,
		environment,
		workspace: project,
		type: SHARED_SECRET,
	}
	for (const [key, requested] of Object.entries(expected)) {
		if (decode.string(secret, key) !== requested)
			throw invalid(`${key} is not the requested one`)
	}
	if (decode.boolean(secret, 'secretValueHidden'))
		throw invalid('its value is hidden from this identity')
	return decode.string(secret, 'secretValue')
}
