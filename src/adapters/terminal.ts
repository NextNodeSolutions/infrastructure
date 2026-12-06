// @types/node types stdio isTTY as true, even though non-TTY streams hold undefined at runtime.
export function isTerminal(): boolean {
	return (
		Object.is(process.stdin.isTTY, true) &&
		Object.is(process.stdout.isTTY, true)
	)
}

export function say(lines: readonly string[]): void {
	process.stdout.write(`${lines.join('\n')}\n`)
}
