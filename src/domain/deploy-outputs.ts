import type { Deployable, DeployEntry } from './deployable.ts'
import type { DeployEnvironment } from './environment.ts'
import type { Executor } from './executor.ts'
import type { Toolchain } from './toolchain.ts'

export type DeployOutputs = {
	readonly node: string
	readonly builds: string
	readonly release_dev: string
	readonly release_staging: string
	readonly release_production: string
}

type CredentialMode = 'vault' | 'github' | 'npm'

type VerifyOutputs = {
	readonly program: string
	readonly credentials: CredentialMode
	readonly hetzner_tailnet: string
}

export type Deploying = {
	readonly toolchain: Toolchain
	readonly executor: Executor
	readonly deployables: readonly Deployable[]
	// Every directory that declares in the repository, deployed by this run or not.
	readonly declared: readonly string[]
}

export const NOTHING_TO_DEPLOY: DeployOutputs = {
	node: '',
	builds: '[]',
	release_dev: '[]',
	release_staging: '[]',
	release_production: '[]',
}

export function verifyOutputs(
	program: string,
	mode: CredentialMode,
	isHetzner: boolean,
): VerifyOutputs {
	return {
		program,
		credentials: mode,
		hetzner_tailnet: String(mode === 'github' && isHetzner),
	}
}

function entriesFor(
	entries: readonly DeployEntry[],
	environment: DeployEnvironment,
): string {
	return JSON.stringify(
		entries.filter(entry => entry.environment === environment),
	)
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
		release_dev: entriesFor(entries, 'dev'),
		release_staging: entriesFor(entries, 'staging'),
		release_production: entriesFor(entries, 'production'),
	}
}
