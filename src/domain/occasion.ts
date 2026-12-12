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
	readonly ref: string
	readonly headSha: string
}

// Only a pull request into the default branch proposes what its merge deploys.
export function proposes(event: PullRequestEvent): boolean {
	return event.baseRef === event.defaultBranch
}

// A push to the default branch deploys and nothing else does: what reaches that branch
// went through its rules, and a workflow on any other branch is the project's own.
export function deploys(event: PushEvent): boolean {
	return event.ref === `refs/heads/${event.defaultBranch}`
}

// A job that holds a credential refuses any other push before anything of the project is
// read and before any credential is asked for. Discovery already asks for no release
// elsewhere: this holds when a job is started without it.
export function refuseUnlessDeploying(event: PushEvent): void {
	if (deploys(event)) return
	throw new Error(
		`Only a push to ${event.defaultBranch} deploys: this run follows a push to ${event.ref} and deploys nothing`,
	)
}
