import type { Plan } from './plan.ts'
import type { Toolchain } from './toolchain.ts'

export type Outputs = {
	readonly node: string
	readonly security: string
	readonly quality: string
	readonly merge: string
	readonly mergeNames: string
	readonly build: string
}

export const NOTHING_TO_CHECK: Outputs = {
	node: '',
	security: '[]',
	quality: '[]',
	merge: '[]',
	mergeNames: '[]',
	build: '',
}

export function outputsFor(
	toolchain: Toolchain | undefined,
	plan: Plan,
): Outputs {
	return {
		node: toolchain ? String(toolchain.nodeMajor) : '',
		security: JSON.stringify(plan.security),
		quality: JSON.stringify(plan.quality),
		merge: JSON.stringify(plan.merge),
		mergeNames: JSON.stringify(plan.merge.map(check => check.name)),
		build: plan.build ? JSON.stringify(plan.build) : '',
	}
}
