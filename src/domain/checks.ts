export type Check = {
	readonly script: string
	readonly label: string
	// Whether a workspace root may declare it too, as one check of the whole repository.
	readonly isRepositoryWide: boolean
}

const KNOWN_CHECKS: readonly Check[] = [
	{ script: 'lint', label: 'Lint', isRepositoryWide: false },
	{ script: 'format:check', label: 'Format', isRepositoryWide: false },
	{ script: 'type-check', label: 'TypeScript', isRepositoryWide: false },
	{ script: 'test:unit', label: 'Unit tests', isRepositoryWide: false },
	{
		script: 'test:integration',
		label: 'Integration tests',
		isRepositoryWide: false,
	},
	{ script: 'test:e2e', label: 'End-to-end tests', isRepositoryWide: false },
	{ script: 'proof:check', label: 'Proofs', isRepositoryWide: true },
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
