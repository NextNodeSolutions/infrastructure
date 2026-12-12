import { DISPATCH_ENVIRONMENTS } from './environment.ts'
import {
	DEPLOY_BRANCH,
	NPM_WORKFLOW,
	RELEASE_CALLER_JOB,
	RELEASE_WORKFLOW,
} from './platform.ts'

// The deploy.yml of every repository that declares a deployable, written as the
// standards' formatter writes YAML so that a project's own format check keeps it as it
// is. Deploy plan refuses any other content, so what a push or manual dispatch on the
// default branch runs with the deploy credentials is decided in this repository alone.
export const DEPLOY_CALLER = [
	'# Deploys pushes to main and manual dispatches through the NextNode platform.',
	'# Deploy plan refuses any other content: see https://github.com/NextNodeSolutions/infrastructure.',
	'name: Deploy',
	'',
	'on:',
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
	'    publish-npm:',
	"        if: github.event_name == 'push'",
	'        permissions:',
	'            actions: read',
	'            contents: read',
	'            deployments: write',
	'            id-token: write',
	`        uses: ${NPM_WORKFLOW}`,
	'',
].join('\n')

export type CallerState = 'in place' | 'missing' | 'changed'

export function callerState(content: string | undefined): CallerState {
	if (!content) return 'missing'
	return content === DEPLOY_CALLER ? 'in place' : 'changed'
}
