import { direct } from '@novelive/format/playback'
import type { CompiledAction } from '@novelive/format/script'
import type { ActivePerformance, StageState } from '../contract/stage'

const relativeActions: Record<string, true> = { move: true, shake: true }

export function activePerformances(
	actions: readonly CompiledAction[],
	stage: StageState,
): ActivePerformance[] {
	return actions.map((action) =>
		relativeActions[action.name] ||
		JSON.stringify(direct(stage, action)) !== JSON.stringify(stage)
			? { restore: 'skip-relative' as const }
			: { restore: 'replay-state' as const, action },
	)
}

export function previewOpening(
	state: StageState,
	actions: readonly CompiledAction[],
): StageState {
	const final = JSON.stringify(actions.reduce(direct, state))
	return actions.reduce((opening, action) => {
		if (
			!['cg', 'fg'].includes(action.name) &&
			!(action.name === 'shadow' && action.args.mode === 'on') &&
			!(
				['bg', 'show', 'hide'].includes(action.name) &&
				action.args.transition === 'none'
			)
		)
			return opening
		const candidate = direct(opening, action)
		return JSON.stringify(actions.reduce(direct, candidate)) === final
			? candidate
			: opening
	}, state)
}

export function stageAssets(state: StageState): string[] {
	return [
		state.background?.assetId,
		state.cg,
		state.foreground,
		...Object.values(state.sprites).map((s) => s.assetId),
	].filter((id): id is string => Boolean(id))
}
