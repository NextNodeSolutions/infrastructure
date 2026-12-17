import { decoder } from './decode.ts'
import { callerFile } from './platform.ts'

import type { Fields } from './decode.ts'

export const NPM_SETUP = 'pnpm setup-npm'
const PLATFORM_CHECKOUT = 'a checkout of NextNodeSolutions/infrastructure'
const GITHUB_PROVIDER = 'github'
const PUBLISH_PERMISSION = 'createPackage'
const APPROVAL_CODE = 'EOTP'
// With --json, npm prints one object per configuration, each starting on a line of its
// own, and prints nothing when the package has none.
const NEXT_OBJECT = /^(?=\{)/m

const decode = decoder(message => new Error(`npm trust list: ${message}`))

export type TrustedPublisher = {
	readonly provider: string
	readonly repository: string | undefined
	readonly file: string | undefined
	readonly environment: string | undefined
	readonly permissions: readonly string[] | undefined
}

export function setupInstruction(project: string): string {
	return `in a terminal, in ${PLATFORM_CHECKOUT} with its dependencies installed, run \`${NPM_SETUP} ${project}\``
}

function publisherOf(fields: Fields): TrustedPublisher {
	return {
		provider: decode.string(fields, 'type'),
		repository: decode.optionalString(fields, 'repository'),
		file: decode.optionalString(fields, 'file'),
		environment: decode.optionalString(fields, 'environment'),
		permissions:
			'permissions' in fields
				? decode.strings(fields, 'permissions')
				: undefined,
	}
}

function parsedObjects(text: string): readonly unknown[] {
	if (text.startsWith('[')) {
		const parsed: unknown = JSON.parse(text)
		return decode.recordList(parsed, 'the listing')
	}
	return text.split(NEXT_OBJECT).map(chunk => {
		const parsed: unknown = JSON.parse(chunk)
		return parsed
	})
}

export function decodeTrustList(printed: string): readonly TrustedPublisher[] {
	const text = printed.trim()
	if (text === '') return []
	return parsedObjects(text).map(entry =>
		publisherOf(decode.record(entry, 'a configuration')),
	)
}

// A configuration made before npm listed permissions allows direct publishing only.
export function trustsDeploy(
	publisher: TrustedPublisher,
	repository: string,
): boolean {
	return (
		publisher.provider === GITHUB_PROVIDER &&
		publisher.repository === repository &&
		publisher.file === callerFile(repository.split('/')[0] ?? '') &&
		!publisher.environment &&
		(publisher.permissions?.includes(PUBLISH_PERMISSION) ?? true)
	)
}

export function asksForApproval(complaint: string): boolean {
	return complaint.includes(APPROVAL_CODE)
}

export function untrustedPackage(
	name: string,
	status: number,
	detail: string,
): string {
	return `npm rejected the publishing identity for ${name} (HTTP ${status}: ${detail}). Check that the run was called from this repository's canonical NextNode workflow and that npm grants it direct publishing. Set up missing trust once with ${setupInstruction('<checkout of this repository at this commit>')}`
}
