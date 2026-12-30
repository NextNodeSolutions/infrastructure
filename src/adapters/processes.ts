import { spawn } from 'node:child_process'
import { Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'

import type { ChildProcessWithoutNullStreams } from 'node:child_process'
import type { Command } from '../domain/commands.ts'
import type { ToolEnvironment } from './environment.ts'

type Output = 'captured' | 'streamed'

function describe(command: Command): string {
	return [command.program, ...command.args].join(' ')
}

// Arguments reach the child as an array: no shell ever reads a value the project wrote.
function spawnCommand(
	command: Command,
	cwd: string,
	output: Output,
	environment?: ToolEnvironment,
): Promise<string> {
	return new Promise((resolve, reject) => {
		const child = spawn(command.program, command.args, {
			cwd,
			env: environment,
			stdio:
				output === 'captured'
					? ['ignore', 'pipe', 'inherit']
					: 'inherit',
		})
		const chunks: Buffer[] = []
		child.stdout?.on('data', (chunk: Buffer) => chunks.push(chunk))
		child.on('error', reject)
		child.on('close', code => {
			if (code === 0) {
				resolve(Buffer.concat(chunks).toString('utf8'))
				return
			}
			reject(
				new Error(
					`${describe(command)} exited with ${code ?? 'a signal'}`,
				),
			)
		})
	})
}

export function capture(
	command: Command,
	cwd: string,
	environment?: ToolEnvironment,
): Promise<string> {
	return spawnCommand(command, cwd, 'captured', environment)
}

// Without an environment the child inherits the job's. With one it gets that and no more.
export async function stream(
	command: Command,
	cwd: string,
	environment?: ToolEnvironment,
): Promise<void> {
	await spawnCommand(command, cwd, 'streamed', environment)
}

export type Attempt = {
	readonly isSuccess: boolean
	readonly printed: string
	readonly complaint: string
}

function collected(chunks: readonly Buffer[]): string {
	return Buffer.concat(chunks).toString('utf8')
}

// For a command that may fail as an answer: what it printed and what it complained about,
// with no terminal attached, so nothing it runs can prompt.
export function attempt(command: Command, cwd: string): Promise<Attempt> {
	return new Promise((resolve, reject) => {
		const child = spawn(command.program, command.args, {
			cwd,
			stdio: ['ignore', 'pipe', 'pipe'],
		})
		const printed: Buffer[] = []
		const complaint: Buffer[] = []
		child.stdout.on('data', (chunk: Buffer) => printed.push(chunk))
		child.stderr.on('data', (chunk: Buffer) => complaint.push(chunk))
		child.on('error', reject)
		child.on('close', code =>
			resolve({
				isSuccess: code === 0,
				printed: collected(printed),
				complaint: collected(complaint),
			}),
		)
	})
}

// For a command whose exit code is the answer.
export function succeeds(command: Command, cwd: string): Promise<boolean> {
	return new Promise((resolve, reject) => {
		const child = spawn(command.program, command.args, {
			cwd,
			stdio: 'ignore',
		})
		child.on('error', reject)
		child.on('close', code => resolve(code === 0))
	})
}

export type InputExchange = {
	readonly cwd: string
	readonly environment?: ToolEnvironment
	readonly input: Iterable<string | Buffer> | AsyncIterable<string | Buffer>
	readonly timeoutMs: number
	readonly proof?: string
}

const MAX_ERROR_CHUNKS = 20

function authenticateOutput(
	child: ChildProcessWithoutNullStreams,
	output: readonly Buffer[],
	proof: string,
): Promise<void> {
	return new Promise((resolve, reject) => {
		const check = (): void => {
			const printed = collected(output)
			const newline = printed.indexOf('\n')
			if (newline < 0 && printed.length <= proof.length) return
			child.stdout.off('data', check)
			if (printed.slice(0, newline) === proof) resolve()
			else
				reject(
					new Error(
						'VPS bootstrap identity did not match the provisioned server',
					),
				)
		}
		child.stdout.on('data', check)
		child.once('close', () =>
			reject(new Error('VPS did not report its bootstrap identity')),
		)
	})
}

function waitForClose(
	child: ChildProcessWithoutNullStreams,
	command: Command,
	errors: readonly Buffer[],
): Promise<void> {
	return new Promise((resolve, reject) => {
		child.once('error', reject)
		child.once('close', code => {
			if (code === 0) resolve()
			else
				reject(
					new Error(
						`${describe(command)} exited with ${code ?? 'a signal'} ${collected(errors).replaceAll(/\s+/g, ' ').trim()}`.trim(),
					),
				)
		})
	})
}

export async function withInput(
	command: Command,
	{ cwd, environment, input, timeoutMs, proof }: InputExchange,
): Promise<string> {
	const child = spawn(command.program, command.args, {
		cwd,
		env: environment,
		stdio: 'pipe',
		signal: AbortSignal.timeout(timeoutMs),
	})
	const output: Buffer[] = []
	const errors: Buffer[] = []
	let authenticated = !proof
	child.stdout.on('data', (chunk: Buffer) => output.push(chunk))
	child.stderr.on('data', (chunk: Buffer) => {
		if (authenticated && errors.length < MAX_ERROR_CHUNKS)
			errors.push(chunk)
	})
	const exited = waitForClose(child, command, errors)
	const deliver = async (): Promise<void> => {
		if (proof) await authenticateOutput(child, output, proof)
		authenticated = true
		await pipeline(Readable.from(input), child.stdin)
	}
	try {
		await Promise.all([exited, deliver()])
		const reported = collected(output)
		return proof ? reported.slice(proof.length + 1) : reported
	} finally {
		if (child.exitCode === null && child.signalCode === null) child.kill()
	}
}

export async function runInOrder(
	commands: readonly Command[],
	cwd: string,
	environment?: ToolEnvironment,
): Promise<void> {
	const [first, ...rest] = commands
	if (!first) return
	await stream(first, cwd, environment)
	await runInOrder(rest, cwd, environment)
}
