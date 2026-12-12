import {
	DEPLOY_BRANCH,
	NPM_WORKFLOW,
	RELEASE_CALLER_JOB,
	RELEASE_WORKFLOW,
} from './platform.ts'

// The deploy.yml of every repository that declares a deployable, written as the
// standards' formatter writes YAML so that a project's own format check keeps it as it
// is. Deploy plan refuses any other content, so what a push to the default branch runs
// with the deploy credentials is decided in this repository alone.
export const DEPLOY_CALLER = [
	'# Deploys every push to main through the NextNode platform. Deploy plan refuses any',
	'# other content: see https://github.com/NextNodeSolutions/infrastructure.',
	'name: Deploy',
	'',
	'on:',
	'    push:',
	`        branches: [${DEPLOY_BRANCH}]`,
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
