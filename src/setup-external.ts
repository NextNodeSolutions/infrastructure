import { setupExternal } from './commands/setup-external.ts'
import { causeOf } from './domain/refusal.ts'

const FIRST_ARGUMENT = 2

try {
	await setupExternal(process.argv.slice(FIRST_ARGUMENT))
} catch (failure: unknown) {
	process.stderr.write(`${causeOf(failure)}\n`)
	process.exitCode = 1
}
