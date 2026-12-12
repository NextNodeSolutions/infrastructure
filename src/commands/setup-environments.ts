import { basename, resolve } from 'node:path'

import {
	declaringDirectories,
	readCheckout,
	readSubjects,
} from '../adapters/checkout.ts'
import { directoriesTracking, originUrl } from '../adapters/git.ts'
import { configureGitHubEnvironment } from '../adapters/github-environments.ts'
import { say } from '../adapters/terminal.ts'
import { NEXTNODE_FILE } from '../domain/declaration.ts'
import { environmentSetupPlan } from '../domain/environment.ts'
import { githubRepository } from '../domain/npm-setup.ts'
import { ENVIRONMENTS_SETUP } from '../domain/platform.ts'

// Run by a person, never by a workflow: reads git-tracked nextnode.toml files only,
// never running the project's package manager or scripts, and synchronizes GitHub
// Environments (main-only branch policy) for the repository.
export async function setupEnvironments(
	argument: string | undefined,
): Promise<void> {
	if (!argument) {
		throw new Error(
			`usage: ${ENVIRONMENTS_SETUP} <checkout of the repository>`,
		)
	}
	const project = resolve(argument)
	const repository = githubRepository(await originUrl(project))
	const directories = await declaringDirectories(
		readCheckout(project),
		checkout => directoriesTracking(NEXTNODE_FILE, checkout.project),
	)
	const subjects = (
		await Promise.all(
			directories.map(directory =>
				readSubjects(project, basename(repository), directory),
			),
		)
	).flat()
	const plan = environmentSetupPlan(
		subjects.map(subject => subject.deployable),
	)
	if (!plan.length) {
		say([
			`${repository}: no Worker or Hetzner deployable declares a GitHub environment.`,
		])
		return
	}
	const configured = await Promise.all(
		plan.map(async entry => {
			await configureGitHubEnvironment(
				repository,
				entry.githubEnvironment,
			)
			return `- ${entry.githubEnvironment}: branch policy main`
		}),
	)
	say([
		`${repository}: configured ${plan.length} GitHub environment(s)`,
		...configured,
	])
}
