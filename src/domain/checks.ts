// When a check runs on a pull request. `quality` runs on every push, drafts included.
// `merge` is the slow part of the merge gate: on pull requests it is deferred while the
// pull request is a draft and runs once it is ready for review.
export type Stage = 'quality' | 'merge'

export type Check = {
	readonly script: string
	readonly label: string
	// Whether a workspace root may declare it too, as one check of the whole repository.
	readonly isRepositoryWide: boolean
	readonly stage: Stage
}

const KNOWN_CHECKS: readonly Check[] = [
	{
		script: 'lint',
		label: 'Lint',
		isRepositoryWide: false,
		stage: 'quality',
	},
	{
		script: 'format:check',
		label: 'Format',
		isRepositoryWide: false,
		stage: 'quality',
	},
	{
		script: 'type-check',
		label: 'TypeScript',
		isRepositoryWide: false,
		stage: 'quality',
	},
	{
		script: 'test:unit',
		label: 'Unit tests',
		isRepositoryWide: false,
		stage: 'quality',
	},
	{
		script: 'test:integration',
		label: 'Integration tests',
		isRepositoryWide: false,
		stage: 'merge',
	},
	{
		script: 'test:e2e',
		label: 'End-to-end tests',
		isRepositoryWide: false,
		stage: 'merge',
	},
	{
		script: 'proof:check',
		label: 'Proofs',
		isRepositoryWide: true,
		stage: 'merge',
	},
]

export const BUILD_SCRIPT = 'build'

// The check the platform runs in every repository, which no repository declares.
export const AUDIT_LABEL = 'Security audit'

export function declaredChecks(scripts: readonly string[]): readonly Check[] {
	return KNOWN_CHECKS.filter(check => scripts.includes(check.script))
}

export function repositoryChecks(scripts: readonly string[]): readonly Check[] {
	return declaredChecks(scripts).filter(check => check.isRepositoryWide)
}

export function hasBuildScript(scripts: readonly string[]): boolean {
	return scripts.includes(BUILD_SCRIPT)
}
