import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { decoder } from '../domain/decode.ts'
import { DEPLOY_BRANCH, VAULT_VARIABLES } from '../domain/platform.ts'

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
			args: [
				'api',
				'--hostname',
				'github.com',
				'--method',
				'PUT',
				endpoint,
				'--input',
				'-',
			],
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
		{
			program: 'gh',
			args: ['api', '--hostname', 'github.com', policiesEndpoint],
		},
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
			args: [
				'api',
				'--hostname',
				'github.com',
				'--method',
				'POST',
				policiesEndpoint,
				'--input',
				'-',
			],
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

export function verifyMainOnlyEnvironment(
	repository: string,
	environment: GitHubEnvironment,
): Promise<void> {
	return inEmptyDirectory(async cwd => {
		const endpoint = `/repos/${repository}/environments/${encodeURIComponent(environment)}`
		const env = await githubFields(cwd, endpoint)
		const branchPolicy = decode.record(
			env.deployment_branch_policy,
			'deployment_branch_policy',
		)
		const listing = await githubFields(
			cwd,
			`${endpoint}/deployment-branch-policies?per_page=100`,
		)
		const policies = decode.records(listing, 'branch_policies')
		const [policy] = policies
		if (
			branchPolicy.protected_branches !== false ||
			branchPolicy.custom_branch_policies !== true ||
			listing.total_count !== 1 ||
			policies.length !== 1 ||
			policy?.name !== DEPLOY_BRANCH ||
			policy.type !== 'branch'
		)
			throw new Error(
				`${repository} ${environment}: use only the ${DEPLOY_BRANCH} branch policy and remove every other branch or tag policy`,
			)
	})
}

async function githubFields(
	cwd: string,
	endpoint: string,
): Promise<Record<string, unknown>> {
	const raw = await capture(
		{ program: 'gh', args: ['api', '--hostname', 'github.com', endpoint] },
		cwd,
	)
	const parsed: unknown = JSON.parse(raw)
	return decode.record(parsed, endpoint)
}

export function readGitHubRepository(repository: string): Promise<{
	readonly name: string
	readonly id: string
	readonly ownerId: string
	readonly defaultBranch: string
}> {
	return inEmptyDirectory(async cwd => {
		const entry = await githubFields(cwd, `/repos/${repository}`)
		const owner = decode.record(entry.owner, 'owner')
		return {
			name: decode.string(entry, 'full_name'),
			id: String(decode.number(entry, 'id')),
			ownerId: String(decode.number(owner, 'id')),
			defaultBranch: decode.string(entry, 'default_branch'),
		}
	})
}

export function verifyActionsSettings(
	repository: string,
	names: readonly string[],
	environment?: GitHubEnvironment,
): Promise<void> {
	return inEmptyDirectory(async cwd => {
		const root = `/repos/${repository}`
		const variables = environment
			? `${root}/environments/${environment}/variables`
			: `${root}/actions/variables`
		await Promise.all(
			names.map(async name => {
				const variable = await githubFields(cwd, `${variables}/${name}`)
				if (!decode.string(variable, 'value').trim())
					throw new Error(`${repository}: ${name} has no value`)
			}),
		)
		if (environment) return
		await githubFields(
			cwd,
			`${root}/actions/secrets/${VAULT_VARIABLES.url}`,
		)
	})
}
