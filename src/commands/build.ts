import { jsonVariable, requiredVariable } from '../adapters/environment.ts'
import { inGroup } from '../adapters/github.ts'
import { runInOrder, stream } from '../adapters/processes.ts'
import { decodeBuildPlan } from '../domain/check-inputs.ts'
import { buildCommands, INSTALL } from '../domain/commands.ts'

const BUILD = 'BUILD'

export async function build(): Promise<void> {
	const project = requiredVariable('GITHUB_WORKSPACE')
	const plan = decodeBuildPlan(jsonVariable(BUILD), BUILD)
	if (!('kind' in plan)) {
		await inGroup('Install dependencies', () => stream(INSTALL, project))
	}
	await runInOrder(buildCommands(plan), project)
}
