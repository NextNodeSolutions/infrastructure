import { BUILD_SCRIPT } from './checks.ts'

import type { Executor } from './executor.ts'
import type { BuildPlan, PnpmBuildPlan, ScriptCheck } from './plan.ts'
import type { CargoCheckName } from './repo-checks.ts'

export type Command = {
	readonly program: string
	readonly args: readonly string[]
}

export function pnpm(...args: readonly string[]): Command {
	return { program: 'pnpm', args }
}

export const INSTALL = pnpm('install', '--frozen-lockfile')

// The audit reads the lockfile and asks the registry: it needs no install.
export const AUDIT = pnpm('audit', '--audit-level', 'high')

export function listPackages(filter: readonly string[]): Command {
	return pnpm('-r', ...filter, 'ls', '--depth', '-1', '--json')
}

const CARGO_CHECK_COMMANDS: Record<CargoCheckName, readonly Command[]> = {
	fmt: [{ program: 'cargo', args: ['fmt', '--check'] }],
	clippy: [
		{
			program: 'cargo',
			args: [
				'clippy',
				'--locked',
				'--all-targets',
				'--',
				'-D',
				'warnings',
			],
		},
	],
	test: [{ program: 'cargo', args: ['test', '--locked'] }],
}

export const CARGO_BUILD: Command = {
	program: 'cargo',
	args: ['build', '--locked', '--release'],
}

const CHECK_COMMANDS: Record<
	Executor,
	(entry: ScriptCheck) => readonly Command[]
> = {
	single: entry => [pnpm('run', entry.script)],
	pnpm: entry => [
		pnpm(
			'-r',
			'--if-present',
			'--filter',
			`${entry.package}^...`,
			'run',
			BUILD_SCRIPT,
		),
		pnpm('-r', '--filter', entry.package, 'run', entry.script),
	],
	turbo: entry => [
		pnpm('exec', 'turbo', 'run', entry.script, `--filter=${entry.package}`),
	],
}

const BUILD_COMMANDS: Record<
	Executor,
	(plan: PnpmBuildPlan) => readonly Command[]
> = {
	single: () => [pnpm('run', BUILD_SCRIPT)],
	pnpm: plan => [
		pnpm(
			'-r',
			'--if-present',
			...plan.packages.map(name => `--filter=${name}...`),
			'run',
			BUILD_SCRIPT,
		),
	],
	turbo: plan => [
		pnpm(
			'exec',
			'turbo',
			'run',
			BUILD_SCRIPT,
			...plan.packages.map(name => `--filter=${name}`),
		),
	],
}

export function checkCommands(entry: ScriptCheck): readonly Command[] {
	return CHECK_COMMANDS[entry.executor](entry)
}

export function cargoCheckCommands(check: CargoCheckName): readonly Command[] {
	return CARGO_CHECK_COMMANDS[check]
}

export function bendCheckCommand(script: string): Command {
	return { program: 'sh', args: [script] }
}

export function pythonUnittestCommand(directory: string): Command {
	return {
		program: 'python3',
		args: ['-B', '-m', 'unittest', 'discover', '-s', directory],
	}
}

export function shellcheckCommand(files: readonly string[]): Command {
	return { program: 'shellcheck', args: ['--', ...files] }
}

export function buildCommands(plan: BuildPlan): readonly Command[] {
	return 'kind' in plan ? [CARGO_BUILD] : BUILD_COMMANDS[plan.executor](plan)
}
