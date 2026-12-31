import { DISPATCH_ENVIRONMENTS } from './environment.ts'
import {
	CHECKS_WORKFLOW,
	DEPLOY_BRANCH,
	DEPLOY_WORKFLOW_PATH,
	DIRECT_RELEASE_SECRETS,
	EXTERNAL_WORKFLOW_FILE,
	isExternalOwner,
	VAULT_VARIABLES,
	NPM_WORKFLOW,
	PLAN_WORKFLOW,
	RELEASE_CALLER_JOB,
	RELEASE_WORKFLOW,
} from './platform.ts'

// The deploy.yml of every repository that declares a deployable, written as the
// standards' formatter writes YAML so that a project's own format check keeps it as it
// is. Deploy plan refuses any other content, so what a push or manual dispatch on the
// default branch runs with the deploy credentials is decided in this repository alone.
const RELEASE_TRIGGERS = [
	'    push:',
	`        branches: [${DEPLOY_BRANCH}]`,
	'    workflow_dispatch:',
	'        inputs:',
	'            environment:',
	'                description: Environment to deploy',
	'                required: true',
	'                type: choice',
	'                options:',
	...DISPATCH_ENVIRONMENTS.map(
		environment => `                    - ${environment}`,
	),
	'',
]

const NPM_CALLER_JOB = [
	'    publish-npm:',
	"        if: github.event_name == 'push'",
	'        permissions:',
	'            actions: read',
	'            contents: read',
	'            deployments: write',
	'            id-token: write',
	`        uses: ${NPM_WORKFLOW}`,
	'',
]

export const DEPLOY_CALLER = [
	'# Deploys pushes to main and manual dispatches through the NextNode platform.',
	'# Deploy plan refuses any other content: see https://github.com/NextNodeSolutions/infrastructure.',
	'name: Deploy',
	'',
	'on:',
	...RELEASE_TRIGGERS,
	'permissions:',
	'    contents: read',
	'',
	'jobs:',
	`    ${RELEASE_CALLER_JOB}:`,
	'        permissions:',
	'            actions: read',
	'            contents: read',
	'            deployments: write',
	'            id-token: write',
	'            packages: write',
	`        uses: ${RELEASE_WORKFLOW}`,
	'        secrets:',
	'            NEXTNODE_DEPLOY_INFISICAL_URL: ${{ secrets.NEXTNODE_DEPLOY_INFISICAL_URL }}',
	...NPM_CALLER_JOB,
].join('\n')

export type CallerState = 'in place' | 'missing' | 'changed'

export function callerState(
	content: string | undefined,
	expected = DEPLOY_CALLER,
): CallerState {
	if (!content) return 'missing'
	return content === expected ? 'in place' : 'changed'
}

// Keep accepting the previous exact caller while the repositories refresh their workflows.
// Discover still refuses dispatches for retired environments before building anything.
export function releaseCallerState(
	content: string | undefined,
	expected: string,
): CallerState | 'legacy' {
	const state = callerState(content, expected)
	if (state !== 'changed') return state
	const previous = expected.replace(
		'                options:\n',
		'                options:\n                    - staging\n',
	)
	return content === previous ? 'legacy' : state
}

export const EXTERNAL_WORKFLOW_PATH = `.github/workflows/${EXTERNAL_WORKFLOW_FILE}`

export const EXTERNAL_CALLER = [
	'# Runs pull request checks and releases through the NextNode platform.',
	'name: NextNode',
	'',
	'on:',
	'    pull_request:',
	`        branches: [${DEPLOY_BRANCH}]`,
	'        types: [opened, synchronize, reopened, ready_for_review]',
	...RELEASE_TRIGGERS,
	'permissions:',
	'    contents: read',
	'',
	'jobs:',
	'    checks:',
	"        if: github.event_name == 'pull_request'",
	'        permissions:',
	'            contents: read',
	'            pull-requests: read',
	`        uses: ${CHECKS_WORKFLOW}`,
	'    deploy-plan:',
	"        if: github.event_name == 'pull_request'",
	'        permissions:',
	'            actions: read',
	'            contents: read',
	'            deployments: read',
	`        uses: ${PLAN_WORKFLOW}`,
	`    ${RELEASE_CALLER_JOB}:`,
	"        if: github.event_name != 'pull_request'",
	'        permissions:',
	'            actions: read',
	'            contents: read',
	'            deployments: write',
	'            id-token: write',
	'            packages: write',
	`        uses: ${RELEASE_WORKFLOW}`,
	'        secrets:',
	...[VAULT_VARIABLES.url, ...DIRECT_RELEASE_SECRETS].map(
		name => `            ${name}: \${{ secrets.${name} }}`,
	),
	...NPM_CALLER_JOB,
].join('\n')

export function deployCaller(owner: string): {
	readonly path: string
	readonly content: string
} {
	return isExternalOwner(owner)
		? { path: EXTERNAL_WORKFLOW_PATH, content: EXTERNAL_CALLER }
		: { path: DEPLOY_WORKFLOW_PATH, content: DEPLOY_CALLER }
}
