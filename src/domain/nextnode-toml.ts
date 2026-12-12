import { PACKAGE_ACCESSES } from './declaration.ts'
import { decoder } from './decode.ts'
import { DEPLOY_ENVIRONMENTS } from './environment.ts'
import {
	decodeHetzner,
	HETZNER_KEY,
	resolveHetzner,
} from './nextnode-hetzner.ts'
import { decodeWorker, resolveWorker, WORKER_KEYS } from './nextnode-worker.ts'
import { refusal } from './refusal.ts'

import type {
	Declaration,
	FileDeclaration,
	PackageDeclaration,
} from './declaration.ts'
import type { Fields } from './decode.ts'
import type { DeployEnvironment } from './environment.ts'
import type { Decoding } from './nextnode-environments.ts'
import type { Refusal } from './refusal.ts'

const PACKAGE_KEY = 'package'

export function decodeNextnodeToml(
	parsed: unknown,
	file: string,
): FileDeclaration {
	const refuse = (message: string): Refusal => refusal(file, message)
	const decoding = { decode: decoder(refuse, 'a table'), refuse }
	const fields = decoding.decode.record(parsed, 'the file')
	decoding.decode.onlyKeys(
		fields,
		[...WORKER_KEYS, PACKAGE_KEY, HETZNER_KEY],
		'the file',
	)
	const packageFields = decoding.decode.optionalRecord(fields, PACKAGE_KEY)
	if (packageFields) return decodePackage(fields, packageFields, decoding)
	const hetzner = decoding.decode.optionalRecord(fields, HETZNER_KEY)
	return hetzner
		? decodeHetzner(fields, hetzner, decoding)
		: decodeWorker(fields, decoding)
}

export function enabledEnvironments(
	declaration: FileDeclaration,
): readonly DeployEnvironment[] {
	switch (declaration.kind) {
		case 'worker':
		case 'hetzner':
			return DEPLOY_ENVIRONMENTS.filter(
				environment =>
					declaration.environments[environment] !== undefined,
			)
		case 'package':
			return []
		default:
			throw new Error('Unsupported deployable declaration')
	}
}

export function resolveDeclaration(
	declaration: FileDeclaration,
	environment: DeployEnvironment,
): Declaration | undefined {
	switch (declaration.kind) {
		case 'worker':
			return resolveWorker(declaration, environment)
		case 'hetzner':
			return resolveHetzner(declaration, environment)
		case 'package':
			return declaration
		default:
			throw new Error('Unsupported deployable declaration')
	}
}

function decodePackage(
	fields: Fields,
	packageFields: Fields,
	{ decode, refuse }: Decoding,
): PackageDeclaration {
	const foreign = Object.keys(fields).filter(key => key !== PACKAGE_KEY)
	if (foreign.length) {
		throw refuse(
			`a file with [${PACKAGE_KEY}] publishes a package and deploys nothing else: remove ${foreign.join(', ')}`,
		)
	}
	decode.onlyKeys(packageFields, ['access'], PACKAGE_KEY)
	return {
		kind: 'package',
		access: decode.oneOf(
			packageFields,
			'access',
			PACKAGE_ACCESSES,
			`${PACKAGE_KEY}.access`,
		),
	}
}
