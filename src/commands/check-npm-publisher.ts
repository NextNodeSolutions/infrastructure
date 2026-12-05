import { jsonVariable } from '../adapters/environment.ts'
import { readPullRequestEvent } from '../adapters/event.ts'
import { annotateError, writeSummary } from '../adapters/github.ts'
import { publishToken } from '../adapters/npm.ts'
import { takeRunIdentity } from '../adapters/run-identity.ts'
import { markdownTable } from '../domain/markdown-table.ts'
import { refuseUnlessStanding } from '../domain/occasion.ts'
import { DEPLOY_WORKFLOW_FILE, NPM_PACKAGE_PAGE } from '../domain/platform.ts'
import { causeOf } from '../domain/refusal.ts'

const PACKAGE_NAME = /^(?:@[a-z0-9._-]+\/)?[a-z0-9._-]+$/

function packageNames(): readonly string[] {
	const packages = jsonVariable('NPM_PACKAGES')
	if (!Array.isArray(packages)) throw new Error('NPM_PACKAGES must be a list')
	return packages.map((name: unknown) => {
		if (typeof name !== 'string' || !PACKAGE_NAME.test(name)) {
			throw new Error('NPM_PACKAGES must contain npm package names')
		}
		return name
	})
}

export async function checkNpmPublisher(): Promise<void> {
	const event = readPullRequestEvent()
	refuseUnlessStanding(event)
	const identity = takeRunIdentity()
	const results = await Promise.all(
		packageNames().map(async name => {
			try {
				await publishToken(identity, name)
				return { name, accepted: true, detail: 'Identity accepted' }
			} catch (failure: unknown) {
				annotateError(causeOf(failure))
				return {
					name,
					accepted: false,
					detail: 'Token exchange failed. See the job log.',
				}
			}
		}),
	)
	const rows = results.map(({ name, detail }) => [
		`\`${name}\``,
		detail,
		`[Open settings](${NPM_PACKAGE_PAGE}/${name}/access)`,
	])
	writeSummary(
		[
			'## npm publisher authorization',
			'',
			...markdownTable(['Package', 'GitHub identity', 'npm'], rows),
			'',
			`For a missing publisher, use organization \`${event.owner}\`, repository \`${event.repository}\`, and workflow \`${DEPLOY_WORKFLOW_FILE}\`. Leave environment empty, enable **Allow npm publish**, and confirm with npm two-factor authentication.`,
			'',
			'Re-run this failed job after saving the npm settings. A successful exchange confirms that npm recognizes GitHub. Direct publish permission is verified by the Release job.',
			'',
		].join('\n'),
	)
	if (results.some(exchange => !exchange.accepted)) {
		throw new Error(
			'npm publisher authorization failed. Open the job summary for package settings.',
		)
	}
}
