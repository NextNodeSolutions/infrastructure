import { DEPLOY_CALLER } from './deploy-caller.ts'
import { short } from './deploy-selection.ts'
import { DEPLOY_ENVIRONMENTS } from './environment.ts'
import { markdownTable } from './markdown-table.ts'
import { DEPLOY_WORKFLOW_PATH, ENVIRONMENTS_SETUP } from './platform.ts'
import { causeOf } from './refusal.ts'
import { ReleaseFailure } from './release-failure.ts'

import type { WorkerDeclaration } from './declaration.ts'
import type { CallerState } from './deploy-caller.ts'
import type { Verdict } from './deploy-selection.ts'
import type { Deployable } from './deployable.ts'
import type { GitHubEnvironment } from './environment.ts'
import type { Links, LinksByEnvironment } from './links.ts'

export type PlanRow = {
	readonly deployable: Deployable
	readonly verdict: Verdict
}

export type Plan = {
	readonly commit: string
	readonly rows: readonly PlanRow[]
	readonly programRevision: string
}

export const NOTHING_DECLARED =
	'Nothing to deploy: the repository holds no nextnode.toml.\n'

export const NOT_DEFAULT_BRANCH =
	'Nothing to deploy: only a push to the default branch deploys.\n'

export const NOT_A_PROPOSAL =
	'Nothing to plan: only a pull request into the default branch proposes a deployment.\n'

function environmentLabel(deployable: Deployable): string {
	if (!deployable.environment) return '-'
	const gate = deployable.approval ? 'gated' : 'auto'
	return `${deployable.environment} (${gate})`
}

function render(heading: string, plan: Plan): string {
	const rows = plan.rows.map(({ deployable, verdict }) => [
		`\`${deployable.name}\``,
		deployable.kind,
		environmentLabel(deployable),
		`\`${deployable.directory}\``,
		verdict.deploys ? 'yes' : 'no',
		verdict.reason,
	])
	return [
		heading,
		'',
		...markdownTable(
			[
				'Deployable',
				'Kind',
				'Environment',
				'Directory',
				'Deploys',
				'Why',
			],
			rows,
		),
		'',
		`Deploy program at \`${plan.programRevision}\`.`,
		'',
	].join('\n')
}

export function renderProposal(plan: Plan): string {
	return render(
		`Plan for \`${short(plan.commit)}\`: what a merge of this pull request deploys.`,
		plan,
	)
}

export function renderRelease(plan: Plan): string {
	return render(`Deploying \`${short(plan.commit)}\`.`, plan)
}

const CALLER_PROBLEMS: Record<Exclude<CallerState, 'in place'>, string> = {
	missing: 'is missing',
	changed: 'differs from the platform caller',
}

export function callerRefusal(state: Exclude<CallerState, 'in place'>): string {
	return `this file ${CALLER_PROBLEMS[state]}. A repository that declares a deployable deploys through it, written exactly as the Deploy plan summary shows`
}

// What a repository that declares a deployable writes in its deploy.yml, byte for byte.
export function renderCallerFix(
	state: Exclude<CallerState, 'in place'>,
): string {
	return [
		`### \`${DEPLOY_WORKFLOW_PATH}\` ${CALLER_PROBLEMS[state]}`,
		'',
		`A push to the default branch deploys through this file, and Deploy plan refuses any other content. Write it exactly as below; the standards' formatter keeps it as it is.`,
		'',
		'```yaml',
		DEPLOY_CALLER.trimEnd(),
		'```',
		'',
	].join('\n')
}

export function renderEnvironmentProtectionFix(
	repository: string,
	missing: readonly GitHubEnvironment[],
): string {
	const list = missing.map(name => `\`${name}\``).join(', ')
	return [
		`### Missing approval reviewers on GitHub environments: ${list}`,
		'',
		`Each gated environment must have required reviewers configured in GitHub before deploying. Run:`,
		'',
		'```sh',
		`${ENVIRONMENTS_SETUP} <checkout of ${repository}>`,
		'```',
		'',
		`Or configure required reviewers directly at https://github.com/${repository}/settings/environments.`,
		'',
	].join('\n')
}

export function renderLinks(links: Links): string {
	const rows = Object.entries(links).map(([name, address]) => [
		`\`${name}\``,
		address,
	])
	if (!rows.length) return ''
	return [
		'',
		'Every Worker with code and every Hetzner service of this repository reads these addresses as variables.',
		'',
		...markdownTable(['Variable', 'Address'], rows),
		'',
	].join('\n')
}

export function renderLinksByEnvironment(grouped: LinksByEnvironment): string {
	const sections = DEPLOY_ENVIRONMENTS.flatMap(environment => {
		const links = grouped[environment]
		if (!links) return []
		const rows = Object.entries(links).map(([name, address]) => [
			environment,
			`\`${name}\``,
			address,
		])
		return rows
	})
	if (!sections.length) return ''
	return [
		'',
		'Every Worker with code and every Hetzner service reads the addresses of its own environment as variables.',
		'',
		...markdownTable(['Environment', 'Variable', 'Address'], sections),
		'',
	].join('\n')
}

export type Fact = readonly [label: string, value: string]

export type Released = {
	readonly name: string
	readonly url: string
	readonly facts: readonly Fact[]
}

function renderFacts(heading: string, facts: readonly Fact[]): string {
	return [heading, '', ...markdownTable(['', ''], facts), ''].join('\n')
}

export function renderReleased(released: Released): string {
	return renderFacts(`### Deployed \`${released.name}\``, released.facts)
}

// What a Worker's build leaves for its release, read from the declaration it staged.
export function stagedWorker(declaration: WorkerDeclaration): readonly Fact[] {
	const { main, assets, databases } = declaration
	const code: readonly Fact[] = main
		? [['Code', `\`${main}\` bundled by Wrangler`]]
		: []
	const files: readonly Fact[] = assets
		? [['Assets', `\`${assets.directory}\``]]
		: []
	const migrations = databases.flatMap(
		({ binding, migrationsDirectory }): readonly Fact[] =>
			migrationsDirectory
				? [
						[
							`Migrations of \`${binding}\``,
							`\`${migrationsDirectory}\``,
						],
					]
				: [],
	)
	return [...code, ...files, ...migrations]
}

export function renderBuilt(name: string, staged: readonly Fact[]): string {
	return [
		renderFacts(`### Built \`${name}\``, staged),
		'The Release job of this run uploads these files as they are.',
		'',
	].join('\n')
}

export type FailedJob = 'build' | 'release'

const FAILURES: Record<FailedJob, { outcome: string; next: string }> = {
	build: {
		outcome: 'was not built',
		next: 'This run releases nothing of it, and the other deployables go on. Fix the build and merge the fix, or re-run the failed jobs of this run when the cause was transient.',
	},
	release: {
		outcome: 'was not deployed',
		next: 'The last deployment that succeeded stays the baseline. Fix the cause and merge the fix, or re-run the failed jobs of this run: both deploy everything since that deployment.',
	},
}

export function renderFailure(
	job: FailedJob,
	name: string,
	cause: string,
): string {
	const { outcome, next } = FAILURES[job]
	return [`### \`${name}\` ${outcome}`, '', cause, '', next, ''].join('\n')
}

export function renderJobFailure(
	job: FailedJob,
	name: string,
	failure: unknown,
): string {
	if (!(failure instanceof ReleaseFailure)) {
		return renderFailure(job, name, causeOf(failure))
	}
	return [
		renderFacts(`### \`${name}\` was not deployed`, failure.facts),
		failure.next,
		'',
	].join('\n')
}
