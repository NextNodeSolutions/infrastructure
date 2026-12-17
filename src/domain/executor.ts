export const EXECUTORS = ['single', 'pnpm', 'turbo'] as const

export type Executor = (typeof EXECUTORS)[number]

export const LOCK_FILE = 'pnpm-lock.yaml'
export const WORKSPACE_FILE = 'pnpm-workspace.yaml'
export const TURBO_FILE = 'turbo.json'

export type RepositoryShape = {
	readonly hasWorkspaceFile: boolean
	readonly hasTurboFile: boolean
}

export function executorFor(shape: RepositoryShape): Executor {
	if (!shape.hasWorkspaceFile) return 'single'
	return shape.hasTurboFile ? 'turbo' : 'pnpm'
}

// pnpm 10 and later let a single package keep a pnpm-workspace.yaml for settings alone
// (allowBuilds, minimumReleaseAge). Only a top-level `packages` key makes it a workspace.
const PACKAGES_KEY = /^["']?packages["']?[ \t]*:/mu

export function declaresWorkspacePackages(workspaceFile: string): boolean {
	return PACKAGES_KEY.test(workspaceFile)
}
