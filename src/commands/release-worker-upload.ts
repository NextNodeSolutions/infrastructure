import { inGroup } from '../adapters/github.ts'
import { runInOrder, stream } from '../adapters/processes.ts'
import {
	prepareWrangler,
	readUpload,
	withWranglerSecrets,
} from '../adapters/wrangler.ts'
import { applyMigrations, upload } from '../domain/deploy-commands.ts'
import { migratedDatabases, releaseConfig } from '../domain/wrangler-config.ts'

import type { Account } from '../adapters/cloudflare-api.ts'
import type { Uploaded } from '../adapters/wrangler.ts'
import type { WorkerDeclaration } from '../domain/declaration.ts'
import type { Release } from '../domain/wrangler-config.ts'
import type { ReleaseContext } from './deploy-job.ts'
import type { DeployedRevision } from './release-policy.ts'

const WORKERS_DEV = /^https:\/\/\S+\.workers\.dev$/

export type WorkerReleaseInput = {
	readonly release: Release
	readonly account: Account
	readonly context: ReleaseContext
	readonly secrets: Readonly<Record<string, string>>
}

export async function uploadRelease({
	release,
	account,
	context,
	secrets,
}: WorkerReleaseInput): Promise<DeployedRevision> {
	const wrangler = prepareWrangler(
		context.root,
		releaseConfig(release),
		account,
	)
	const migrations = migratedDatabases(release).map(database =>
		applyMigrations(wrangler.program, wrangler.config, database),
	)
	await inGroup('Apply the migrations', () =>
		runInOrder(migrations, wrangler.directory, wrangler.environment),
	)
	await inGroup('Upload the Worker', () =>
		withWranglerSecrets(wrangler, secrets, file =>
			stream(
				upload(
					wrangler.program,
					wrangler.config,
					context.event.headSha,
					file,
				),
				wrangler.directory,
				wrangler.environment,
			),
		),
	)
	const uploaded = readUpload(wrangler)
	return {
		url: addressOf(release.declaration, uploaded),
		version: uploaded.version,
	}
}

function addressOf(declaration: WorkerDeclaration, uploaded: Uploaded): string {
	if (declaration.domain) return `https://${declaration.domain}`
	const address = uploaded.targets.find(target => WORKERS_DEV.test(target))
	if (!address) throw new Error('Wrangler reported no address for the Worker')
	return address
}
