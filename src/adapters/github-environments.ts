import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { decoder } from '../domain/decode.ts'
import { DEPLOY_BRANCH } from '../domain/platform.ts'

import { capture, withInput } from './processes.ts'

import type { GitHubEnvironment } from '../domain/environment.ts'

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

async function putEnvironment(cwd: string, endpoint: string): Promise<void> {
	// Omit `reviewers` because GitHub Team rejects environment reviewer rules on private
	// repositories (HTTP 422); human gating is enforced via workflow_dispatch instead.
	const payload = JSON.stringify({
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
): Promise<void> {
	const endpoint = `/repos/${repository}/environments/${encodeURIComponent(environment)}`
	return inEmptyDirectory(async cwd => {
		await putEnvironment(cwd, endpoint)
		await ensureMainBranchPolicy(cwd, endpoint)
	})
}
