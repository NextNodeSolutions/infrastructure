// What the pull request is when the merge checks are about to run. GitHub starts a ruleset
// workflow when a pull request is opened, pushed to or reopened, never when a draft is
// marked ready for review. So the run of a draft must fail here: a skipped gate counts as
// passed, and the pull request would merge once marked ready without these checks running.
export type Readiness = 'draft' | 'ready for review' | 'not a pull request'

export function decodeMergeNames(
	parsed: unknown,
	source: string,
): readonly string[] {
	if (!Array.isArray(parsed) || !parsed.length)
		throw new Error(`${source}: must be a non-empty list of check names`)
	return parsed.map((entry: unknown) => {
		if (typeof entry !== 'string' || !entry)
			throw new Error(`${source}: entries must be non-empty strings`)
		return entry
	})
}

function listed(names: readonly string[]): string {
	return names.join(', ')
}

export function draftRefusal(names: readonly string[]): string {
	return `This pull request is a draft, so ${listed(names)} did not run and it cannot merge. Mark it ready for review, then re-run the failed jobs of this run, or push a commit.`
}

export function renderReadiness(
	readiness: Readiness,
	names: readonly string[],
): string {
	const said: Record<Readiness, string> = {
		draft: draftRefusal(names),
		'ready for review': `The pull request is ready for review: ${listed(names)} run now and gate the merge.`,
		'not a pull request': `Not a pull request run: ${listed(names)} run now.`,
	}
	return `${said[readiness]}\n`
}
