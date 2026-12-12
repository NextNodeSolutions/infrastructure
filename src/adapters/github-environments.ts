import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { decoder } from '../domain/decode.ts'
import { DEPLOY_BRANCH } from '../domain/platform.ts'

import { refusedBy } from './github-api.ts'
import { fieldsOf, isSuccess, NOT_FOUND } from './http.ts'
import { capture, withInput } from './processes.ts'

import type { GitHubEnvironment } from '../domain/environment.ts'
import type { GitHub } from './github-api.ts'

const decode = decoder(message => new Error(`GitHub environments: ${message}`))
const GH_TIMEOUT_MS = 30_000

async function inEmptyDirectory<Result>(
	work: (directory: string) => Promise<Result>,
): Promise<Result> {
	const directory = mkdtempSync(join(tmpdir(), 'nextnode-gh-'))
	try {
		return await work(directory)
	} finally {
		rmSync(directory, { recursive: true, force: true })
	}
}

// Checks whether a repository's GitHub Environment actually enforces human approval
// (required_reviewers). A missing environment (404) would be auto-created unprotected by
// GitHub Actions when a job targets it, so it returns false.
export async function hasRequiredReviewers(
	api: GitHub,
	environment: GitHubEnvironment,
): Promise<boolean> {
	const reply = await api.get(
		`/environments/${encodeURIComponent(environment)}`,
	)
	if (reply.status === NOT_FOUND) return false
	if (!isSuccess(reply)) {
		throw refusedBy(reply, `read GitHub environment ${environment}`)
	}
	const body = fieldsOf(reply, `GitHub environment ${environment}`)
	const rules = decode.records(body, 'protection_rules')
	return rules.some(rule => {
		if (rule.type !== 'required_reviewers') return false
		return decode.records(rule, 'reviewers').length > 0
	})
}

export type AuthenticatedUser = {
	readonly id: number
	readonly login: string
}

export function authenticatedGitHubUser(): Promise<AuthenticatedUser> {
	return inEmptyDirectory(async cwd => {
		const raw = await capture(
			{ program: 'gh', args: ['api', '/user'] },
			cwd,
		)
		const parsed: unknown = JSON.parse(raw)
		const user = decode.record(parsed, 'gh api /user')
		return {
			id: decode.number(user, 'id'),
			login: decode.string(user, 'login'),
		}
	})
}

async function putEnvironment(
	cwd: string,
	endpoint: string,
	reviewerId: number | undefined,
): Promise<void> {
	const reviewers = reviewerId ? [{ type: 'User', id: reviewerId }] : []
	const payload = JSON.stringify({
		reviewers,
		deployment_branch_policy: {
			protected_branches: false,
			custom_branch_policies: true,
		},
	})
	await withInput(
		{
			program: 'gh',
			args: ['api', '--method', 'PUT', endpoint, '--input', '-'],
		},
		{ cwd, input: [payload], timeoutMs: GH_TIMEOUT_MS },
	)
}

async function ensureMainBranchPolicy(
	cwd: string,
	endpoint: string,
): Promise<void> {
	const policiesEndpoint = `${endpoint}/deployment-branch-policies`
	const policiesRaw = await capture(
		{ program: 'gh', args: ['api', policiesEndpoint] },
		cwd,
	)
	const policiesParsed: unknown = JSON.parse(policiesRaw)
	const policies = decode.records(
		decode.record(policiesParsed, 'deployment-branch-policies'),
		'branch_policies',
	)
	const hasMain = policies.some(
		policy => policy.name === DEPLOY_BRANCH && policy.type === 'branch',
	)
	if (hasMain) return
	await withInput(
		{
			program: 'gh',
			args: ['api', '--method', 'POST', policiesEndpoint, '--input', '-'],
		},
		{
			cwd,
			input: [JSON.stringify({ name: DEPLOY_BRANCH, type: 'branch' })],
			timeoutMs: GH_TIMEOUT_MS,
		},
	)
}

export function configureGitHubEnvironment(
	repository: string,
	environment: GitHubEnvironment,
	reviewerId: number | undefined,
): Promise<void> {
	const endpoint = `/repos/${repository}/environments/${encodeURIComponent(environment)}`
	return inEmptyDirectory(async cwd => {
		await putEnvironment(cwd, endpoint, reviewerId)
		await ensureMainBranchPolicy(cwd, endpoint)
	})
}
