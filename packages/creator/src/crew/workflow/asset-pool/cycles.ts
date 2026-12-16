import type { AssetPoolTask } from './types'

export function detectCyclicAssets(
	tasks: readonly AssetPoolTask[],
): Set<string> {
	const baseById = new Map<string, string | undefined>()
	for (const task of tasks) {
		baseById.set(task.assetId, task.baseAssetId)
	}

	const cyclic = new Set<string>()
	const state = new Map<string, 'visiting' | 'done'>()

	const visit = (assetId: string, stack: string[]): boolean => {
		if (cyclic.has(assetId)) return true
		const currentState = state.get(assetId)
		if (currentState === 'done') return false
		if (currentState === 'visiting') {
			const cycleStart = stack.indexOf(assetId)
			for (let i = Math.max(0, cycleStart); i < stack.length; i++) {
				cyclic.add(stack[i])
			}
			cyclic.add(assetId)
			return true
		}

		state.set(assetId, 'visiting')
		stack.push(assetId)
		const baseId = baseById.get(assetId)
		let hitsCycle = false
		if (baseId && baseById.has(baseId)) {
			if (visit(baseId, stack)) {
				hitsCycle = true
				cyclic.add(assetId)
			}
		}
		stack.pop()
		state.set(assetId, 'done')
		return hitsCycle
	}

	for (const task of tasks) {
		visit(task.assetId, [])
	}

	return cyclic
}
