import { join } from 'node:path'

import { readJsonFile } from '../adapters/files.ts'
import { readFileAt } from '../adapters/github-api.ts'
import {
	callerState,
	PR_CALLER,
	PR_WORKFLOW_PATH,
} from '../domain/deploy-caller.ts'
import { needsVault } from '../domain/deploy-commands.ts'
import {
	EXTERNAL_REPOSITORIES,
	externalAdmission,
	findExternalAdmission,
	externalAudiences,
	isExternalOwner,
	externalTargetReason,
} from '../domain/external-repository.ts'
import { DEPLOY_WORKFLOW_PATH } from '../domain/platform.ts'

import type { GitHub } from '../adapters/github-api.ts'
import type { PlanRow } from '../domain/deploy-summary.ts'
import type { ExternalVault } from '../domain/external-repository.ts'
import type { DeployEvent, RunRepository } from '../domain/occasion.ts'
import type { Subject } from '../domain/subject.ts'

function externalRegistry(root: string): unknown {
	return readJsonFile(
		join(root, EXTERNAL_REPOSITORIES),
		EXTERNAL_REPOSITORIES,
	)
}

export function externalPlanRows(
	root: string,
	event: RunRepository,
	rows: readonly PlanRow[],
	subjects: readonly Subject[],
): readonly PlanRow[] {
	if (
		!isExternalOwner(event.owner) ||
		!subjects.some(({ declaration }) => needsVault(declaration.kind))
	)
		return rows
	const subjectsByName = new Map(
		subjects.map(subject => [subject.deployable.name, subject]),
	)
	const admission = findExternalAdmission(externalRegistry(root), event)
	if (!admission) {
		const reason = `${event.owner}/${event.repository}: external repository ID ${event.repositoryId} has no platform release admission`
		return rows.map(row =>
			needsVault(row.deployable.kind)
				? { ...row, verdict: { deploys: false, reason } }
				: row,
		)
	}
	return rows.map(row => {
		if (!needsVault(row.deployable.kind)) return row
		const subject = subjectsByName.get(row.deployable.name)
		if (!subject)
			throw new Error(`Missing declaration for ${row.deployable.name}`)
		const reason = externalTargetReason(
			admission,
			event.defaultBranch,
			subject,
		)
		return reason ? { ...row, verdict: { deploys: false, reason } } : row
	})
}

export async function verifyExternalRelease(
	root: string,
	api: GitHub,
	event: DeployEvent,
	subject: Subject,
): Promise<ExternalVault | undefined> {
	if (!isExternalOwner(event.owner)) return undefined
	const admission = externalAdmission(externalRegistry(root), event)
	const reason = externalTargetReason(admission, event.defaultBranch, subject)
	if (reason) throw new Error(`${admission.repository}: ${reason}`)
	const [caller, prCaller] = await Promise.all([
		readFileAt(api, DEPLOY_WORKFLOW_PATH, event.headSha),
		readFileAt(api, PR_WORKFLOW_PATH, event.headSha),
	])
	if (callerState(caller) !== 'in place') {
		throw new Error(
			`${DEPLOY_WORKFLOW_PATH} must match the canonical Deploy caller`,
		)
	}
	if (prCaller !== PR_CALLER) {
		throw new Error(
			`${PR_WORKFLOW_PATH} must match the canonical pull request caller`,
		)
	}
	return {
		hostnameSha256: admission.vaultHostnameSha256,
		audiences: externalAudiences(event.repositoryId),
	}
}
