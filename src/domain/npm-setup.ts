import { scopeRegistry } from './deploy-commands.ts'
import { markdownTable } from './markdown-table.ts'
import { PLACEHOLDER } from './npm-stage.ts'
import { setupInstruction } from './npm-trust.ts'
import { callerFile, NPM_PACKAGE_PAGE } from './platform.ts'

import type { Command } from './commands.ts'
import type { PublishedAs } from './subject.ts'

const HOUR_MS = 3_600_000
// npm drops a trusted publisher that has not published within two days of being set.
const VALIDATION_HOURS = 48
const GITHUB_REMOTE =
	/^(?:[a-z][a-z+]*:\/\/)?(?:[^@/\s]+@)?github\.com(?::\d+)?[:/]([a-z0-9-]+)\/([a-z0-9_.-]+?)(?:\.git)?\/?$/i
// The public version npm creates a package with when the first stage of it arrives.
const NPM_STAGE_VERSION = '0.0.0-stage'
const STAGING_VERSIONS = [NPM_STAGE_VERSION, PLACEHOLDER.version]

export type SetupOutcome =
	| { readonly kind: 'nothing to publish'; readonly published: PublishedAs }
	| { readonly kind: 'trusted already'; readonly published: PublishedAs }
	| {
			readonly kind: 'trusted now'
			readonly published: PublishedAs
			readonly isCreated: boolean
	  }

export function githubRepository(remote: string): string {
	const parts = GITHUB_REMOTE.exec(remote.trim())
	if (!parts) {
		throw new Error(
			'origin is not a repository on GitHub, where the Deploy workflow runs',
		)
	}
	const [, owner, name] = parts
	return `${owner}/${name}`
}

// Staging takes both versions for good, so a release that declares one could never publish.
export function refuseStagingVersion(published: PublishedAs): void {
	if (!STAGING_VERSIONS.includes(published.version)) return
	throw new Error(
		`${published.name}: creating the package takes ${STAGING_VERSIONS.join(' and ')} on npm, so it could never publish ${published.version}. Declare another version, then run this again.`,
	)
}

export function placeholderManifest(
	name: string,
	repository: string,
): Record<string, unknown> {
	return {
		name,
		version: PLACEHOLDER.version,
		description: `Reserved for the Deploy workflow of ${repository}`,
		repository: {
			type: 'git',
			url: `git+https://github.com/${repository}.git`,
		},
	}
}

function npm(registry: string, ...args: readonly string[]): Command {
	return { program: 'npm', args: [...args, `--registry=${registry}`] }
}

export function whoAmI(registry: string): Command {
	return npm(registry, 'whoami')
}

export function stagePlaceholder(name: string, registry: string): Command {
	return npm(
		registry,
		'stage',
		'publish',
		'--access',
		'public',
		'--tag',
		PLACEHOLDER.tag,
		'--ignore-scripts',
		...scopeRegistry(name, registry),
	)
}

export function listStages(name: string, registry: string): Command {
	return npm(registry, 'stage', 'list', name, '--json')
}

export function listTrust(name: string, registry: string): Command {
	return npm(registry, 'trust', 'list', name, '--json')
}

// The same listing for the person to read, which npm runs only after its approval.
export function showTrust(name: string, registry: string): Command {
	return npm(registry, 'trust', 'list', name)
}

export function trustDeploy(
	name: string,
	repository: string,
	registry: string,
): Command {
	return npm(
		registry,
		'trust',
		'github',
		name,
		'--file',
		callerFile(repository.split('/')[0] ?? ''),
		'--repository',
		repository,
		'--allow-publish',
		'--yes',
	)
}

function minuteOf(moment: Date): string {
	const [day, time = ''] = moment.toISOString().split('T')
	return `${day} ${time.slice(0, time.lastIndexOf(':'))} UTC`
}

export function setupIntro(
	repository: string,
	packages: readonly PublishedAs[],
): string {
	return `npm for ${repository}: ${packages.map(({ name }) => name).join(', ') || 'no package is declared'}.`
}

export const APPROVAL_HINT =
	'npm asks for its approval in the browser once. On its page, tick the option that skips two-factor authentication for 5 minutes, so the other packages pass without asking again.'

function outcomeLine(
	outcome: SetupOutcome,
	repository: string,
	deadline: string,
): string {
	const { name, version } = outcome.published
	if (outcome.kind === 'nothing to publish')
		return `${name}: ${version} is on npm already and no release is pending, so nothing was set: npm would drop a trust that no release uses within ${VALIDATION_HOURS} hours. Run this again on the branch that raises the version.`
	if (outcome.kind === 'trusted already')
		return `${name}: npm already trusts ${repository} ${callerFile(repository.split('/')[0] ?? '')}. Nothing changed. A trust that never published within ${VALIDATION_HOURS} hours of being set has expired, and the release of ${version} refuses it: then delete it in the package's settings on npmjs.com and run this again.`
	const created = outcome.isCreated
		? `created with npm's public ${NPM_STAGE_VERSION} placeholder (the staged ${PLACEHOLDER.version} behind it stays unapproved and installs nothing), `
		: ''
	return `${name}: ${created}npm now trusts ${repository} ${callerFile(repository.split('/')[0] ?? '')}. The next Deploy run that reaches it publishes ${version}: merge before ${deadline}. Past that the trust expires: delete it in the package's settings on npmjs.com, then run this again.`
}

export function setupReport(
	outcomes: readonly SetupOutcome[],
	repository: string,
	now: Date,
): readonly string[] {
	const deadline = minuteOf(
		new Date(now.getTime() + VALIDATION_HOURS * HOUR_MS),
	)
	return outcomes.map(outcome => outcomeLine(outcome, repository, deadline))
}

export type NpmSetupRow = {
	readonly name: string
	readonly registry: 'listed' | 'not visible'
}

export function renderNpmSetup(
	repository: string,
	packages: readonly NpmSetupRow[],
): string {
	if (!packages.length) return ''
	const rows = packages.map(({ name, registry }) => {
		const path = name.split('/').map(encodeURIComponent).join('/')
		const action =
			registry === 'listed'
				? `[Open npm settings](<${NPM_PACKAGE_PAGE}/${path}/access>) if publisher setup is needed`
				: 'Create the npm entry and authorize GitHub with the setup command below'
		return [`\`${path.replace('%40', '@')}\``, action]
	})
	const [owner, repo] = repository.split('/')
	const setup = setupInstruction('<checkout of this PR branch>')
	return [
		'### First-time npm publisher setup',
		'',
		...markdownTable(
			[
				'Package with a version to publish',
				'Action for first-time setup',
			],
			rows,
		),
		'',
		`If a package has no visible registry entry, ${setup}.`,
		'',
		`To configure an existing entry in npm settings, add a GitHub Actions trusted publisher for organization \`${owner}\`, repository \`${repo}\`, workflow \`${callerFile(owner ?? '')}\`, and an empty environment. Enable **Allow npm publish** and confirm with npm two-factor authentication.`,
		'',
		`Complete setup just before merging. npm requires a first successful publication within ${VALIDATION_HOURS} hours. The **npm publisher authorization** job of the run that follows the merge verifies GitHub's identity.`,
		'',
	].join('\n')
}

export const TERMINAL_REQUIRED =
	'npm asks for its approval in the browser only when it runs in a terminal. Open a terminal tab and run this command there.'
