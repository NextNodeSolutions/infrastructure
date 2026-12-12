import { needsVault } from './deploy-commands.ts'

import type { Declaration } from './declaration.ts'
import type { Deployable, DeployEntry } from './deployable.ts'
import type { Executor } from './executor.ts'
import type { Toolchain } from './toolchain.ts'

export type DeployOutputs = {
	readonly node: string
	readonly builds: string
}

export type VerifyOutputs = {
	readonly program: string
	readonly vault: string
}

export type Deploying = {
	readonly toolchain: Toolchain
	readonly executor: Executor
	readonly deployables: readonly Deployable[]
	// Every directory that declares in the repository, deployed by this run or not.
	readonly declared: readonly string[]
}

export const NOTHING_TO_DEPLOY: DeployOutputs = { node: '', builds: '[]' }

const VAULT_NEEDED = 'true'

export function verifyOutputs(
	program: string,
	kind: Declaration['kind'],
): VerifyOutputs {
	return { program, vault: needsVault(kind) ? VAULT_NEEDED : '' }
}

export function deployOutputs(deploying: Deploying): DeployOutputs {
	const { executor } = deploying
	const entries: readonly DeployEntry[] = deploying.deployables.map(
		deployable => ({
			...deployable,
			executor,
			siblings:
				deployable.kind === 'package'
					? []
					: deploying.declared.filter(
							directory => directory !== deployable.directory,
						),
		}),
	)
	return {
		node: String(deploying.toolchain.nodeMajor),
		builds: JSON.stringify(entries),
	}
}
