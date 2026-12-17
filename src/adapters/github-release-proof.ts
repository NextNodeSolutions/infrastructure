import { decoder } from '../domain/decode.ts'
import { deployCaller } from '../domain/deploy-caller.ts'
import {
	DEPLOY_BRANCH,
	DEPLOY_WORKFLOW_PATH,
	RELEASE_CALLER_JOB,
	RELEASE_WORKFLOW,
} from '../domain/platform.ts'
import { runIdIn } from '../domain/run.ts'

import { anyInPages, refusedBy } from './github-api.ts'
import { fieldsOf, isSuccess, NOT_FOUND, recordsOf } from './http.ts'

import type { Fields } from '../domain/decode.ts'
import type { GitHub } from './github-api.ts'

// The name the Release job takes per deployable, under the job of the repository's
// deploy.yml that calls it: a run proves a release only through it and the workflows'
// paths, so they change together with deploy.yml and the caller.
const releaseJob = (environment: string): string =>
	`${RELEASE_CALLER_JOB} / Release ${environment}`
const decode = decoder(message => new Error(`GitHub release proof: ${message}`))

export type RecordedRelease = {
	readonly id: number
	readonly commit: string
	readonly environment: string
}

type ReleaseProof = Omit<RecordedRelease, 'id'> & {
	readonly logUrl: string
}

// Every attempt of the run: a re-run lists only its own jobs unless asked for all, and
// the attempt that released may be an earlier one.
async function hasSuccessfulRelease(
	api: GitHub,
	run: string,
	environment: string,
): Promise<boolean> {
	return anyInPages(
		api,
		{
			path: `/actions/runs/${run}/jobs?filter=all`,
			action: 'verify release jobs',
			entries: reply =>
				decode.records(fieldsOf(reply, 'release jobs'), 'jobs'),
		},
		jobs =>
			jobs.some(
				job =>
					job.name === releaseJob(environment) &&
					job.conclusion === 'success',
			),
	)
}

// Deploy plan keeps every deploy.yml on the default branch to the platform's caller, so
// a push run of it there ran this repository's release workflow at main.
function callsReleaseWorkflow(run: Fields): boolean {
	return decode
		.records(run, 'referenced_workflows')
		.some(
			workflow =>
				workflow.path === RELEASE_WORKFLOW &&
				workflow.ref === 'refs/heads/main',
		)
}

function isDeployRunEvent(event: unknown): boolean {
	return event === 'push' || event === 'workflow_dispatch'
}

function matchesCallerPath(run: Fields): boolean {
	// Keep successful releases from before the external caller migration as baselines.
	if (run.path === DEPLOY_WORKFLOW_PATH) return true
	const repository = decode.record(run.repository, 'repository')
	const [owner = ''] = decode.string(repository, 'full_name').split('/')
	return run.path === deployCaller(owner).path
}

async function wasReleasedByPipeline(
	api: GitHub,
	proof: ReleaseProof,
): Promise<boolean> {
	const runId = runIdIn(proof.logUrl)
	if (!runId) return false
	const reply = await api.get(`/actions/runs/${runId}`)
	if (reply.status === NOT_FOUND) return false
	if (!isSuccess(reply)) throw refusedBy(reply, 'verify a release run')
	const run = fieldsOf(reply, 'release run')
	if (
		!isDeployRunEvent(run.event) ||
		!matchesCallerPath(run) ||
		run.head_branch !== DEPLOY_BRANCH ||
		run.head_sha !== proof.commit ||
		!callsReleaseWorkflow(run)
	)
		return false
	return hasSuccessfulRelease(api, runId, proof.environment)
}

async function hasReleaseProof(
	api: GitHub,
	record: RecordedRelease,
	statuses: readonly Fields[],
): Promise<boolean> {
	const [status, ...older] = statuses
	if (!status) return false
	if (
		status.state === 'success' &&
		(await wasReleasedByPipeline(api, {
			...record,
			logUrl: decode.string(status, 'log_url'),
		}))
	)
		return true
	return hasReleaseProof(api, record, older)
}

export async function successfulPipelineDeployment(
	api: GitHub,
	record: RecordedRelease,
): Promise<boolean> {
	return anyInPages(
		api,
		{
			path: `/deployments/${record.id}/statuses`,
			action: 'read deployment statuses',
			entries: reply => recordsOf(reply, 'GitHub release proof'),
		},
		statuses => hasReleaseProof(api, record, statuses),
	)
}
