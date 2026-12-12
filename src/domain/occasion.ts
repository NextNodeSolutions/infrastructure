import type { DeployEnvironment, DispatchEnvironment } from './environment.ts'

export const VISIBILITIES = ['public', 'private', 'internal'] as const

export type Visibility = (typeof VISIBILITIES)[number]

// The repository a run serves, as the event GitHub wrote for the run names it.
export type RunRepository = {
	readonly owner: string
	readonly repository: string
	readonly repositoryId: string
	readonly visibility: Visibility
	readonly defaultBranch: string
}

export type PullRequestEvent = RunRepository & {
	readonly number: number
	readonly baseRef: string
	readonly headSha: string
}

export type PushEvent = RunRepository & {
	readonly trigger: 'push'
	readonly ref: string
	readonly headSha: string
}

export type DispatchEvent = RunRepository & {
	readonly trigger: 'workflow_dispatch'
	readonly ref: string
	readonly headSha: string
	readonly environment: DispatchEnvironment
}

export type DeployEvent = PushEvent | DispatchEvent

export type GatedTarget = {
	readonly environment: DeployEnvironment | undefined
	readonly approval: boolean
}

// Only a pull request into the default branch proposes what its merge deploys.
export function proposes(event: PullRequestEvent): boolean {
	return event.baseRef === event.defaultBranch
}

// Only a push or manual dispatch on the default branch deploys: what reaches that branch
// went through its rules, and a workflow on any other branch is the project's own.
export function deploys(event: DeployEvent): boolean {
	return event.ref === `refs/heads/${event.defaultBranch}`
}

// A job that holds a credential refuses any other branch before anything of the project is
// read and before any credential is asked for. Discovery already asks for no release
// elsewhere: this holds when a job is started without it.
export function refuseUnlessDeploying(event: DeployEvent): void {
	if (deploys(event)) return
	throw new Error(
		`Only ${event.defaultBranch} deploys: this ${event.trigger} run targets ${event.ref} and deploys nothing`,
	)
}

// Decides whether a run trigger is allowed to release a target: pushes deploy auto
// environments only, while workflow_dispatch deploys the explicitly selected environment.
export function gateReason(
	event: DeployEvent,
	target: GatedTarget,
): string | undefined {
	switch (event.trigger) {
		case 'push':
			if (!target.approval) return undefined
			return `awaits manual dispatch (Run workflow with environment=${target.environment ?? 'production'})`
		case 'workflow_dispatch':
			if (target.environment === event.environment) return undefined
			return `not targeted by this ${event.environment} dispatch`
		default:
			throw new Error('Unsupported deploy trigger')
	}
}

// Enforced in Release jobs before Tailscale or vault access against the committed
// declaration, so a compromised Discover output cannot release a gated target on push or
// cross-release another environment during a dispatch.
export function refuseUnlessGatePermits(
	event: DeployEvent,
	target: GatedTarget & { readonly name: string },
): void {
	const reason = gateReason(event, target)
	if (reason) {
		throw new Error(`${target.name}: refused by release gate (${reason})`)
	}
}
