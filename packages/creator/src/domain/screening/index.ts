import { direct, emptyStage, stageView } from '@novelive/format/playback'
import {
	type CompiledAction,
	compileEditorScript,
	nameplate,
	type ScriptLine,
} from '@novelive/format/script'
import type { ScreeningFinding } from '../../contract'
import { contentRevision } from '../project'
import type { ScreeningDraft } from './gaze'
import { screeningDepicted } from './presence'

export { gazeExchanges, type ScreeningDraft } from './gaze'
export { checkNarration, type Narration } from './narration'
export {
	checkPresence,
	pictureCast,
	type ScreeningImages,
	screeningDepicted,
	visibleCast,
} from './presence'
export {
	type Aftermath,
	eventStarts,
	type Landing,
	returnFindings,
} from './return'
export { observeChange, stateFindings } from './state'
export {
	readVisiblePlan,
	type ScenePlan,
	type SceneReceipt,
	type VisibleChange,
	type VisibleDecision,
	type VoiceOff,
	visibleLineKeys,
} from './visible'

/** Keep one timeline across scene boundaries. Includes compiler-inserted clear/exit actions. */
export function screeningTimeline(
	input: ScreeningDraft,
	depicted = screeningDepicted(undefined, input),
) {
	const { registry, speakerNames, paragraphIds, customMarks } = input
	const compiled = compileEditorScript(input.scenes, {
		assets: registry.entries,
		speakers: Object.keys(speakerNames),
		paragraphIds,
		customMarks,
	})
	const assets = new Map(registry.entries.map((entry) => [entry.id, entry]))
	const present = new Map<ScriptLine, boolean>()
	let state = emptyStage()
	const endCast = new Map<string, Set<string>>()
	let pending: CompiledAction[] = []
	let waits: { afterActions: number; seconds?: number }[] = []
	let black = false
	const timeline = compiled.flatMap(({ beats }, sceneIndex) => {
		const sceneId = input.scenes[sceneIndex].sceneId
		const rows = beats.flatMap(({ line, actions }, index) => {
			for (const action of actions) state = direct(state, action)
			pending.push(...actions)
			const view = stageView(state, depicted.rendered)
			const dark = !view.background && !view.cover && !view.sprites.length
			if (line?.type !== 'text') {
				if (line?.type === 'wait') {
					waits.push({ afterActions: pending.length, seconds: line.seconds })
					black ||= dark && line.seconds !== 0
				}
				return []
			}
			const outfits = Object.values(state.sprites).map(
				(sprite) => sprite.assetId,
			)
			if (line.speaker)
				present.set(
					line,
					outfits.some((asset) => asset.split('/')[0] === line.speaker),
				)
			if (!line.id) throw new Error('编译后的台词缺少编号。')
			const used = [
				state.background?.assetId,
				state.cg,
				state.foreground,
				...outfits,
			].flatMap((id) => (id ? (assets.get(id) ?? []) : []))
			const changes = pending.map(({ name }) => name)
			const evidence: ScreeningFinding['context'][number] = {
				sceneId,
				lineId: line.id,
				number: index + 1,
				speaker: nameplate(line, speakerNames[line.speaker ?? '']) ?? '',
				text: line.content
					.map((part) => (part.type === 'text' ? part.text : ''))
					.join(''),
				changes,
			}
			const basis = contentRevision([
				sceneId,
				line.id,
				line.kind,
				line.speaker,
				line.content,
				evidence.speaker,
				state,
				used,
				pending.map(({ name, args }) => [name, args]),
				line.click,
				waits,
				black,
			])
			const row = {
				line,
				state,
				view,
				used,
				evidence,
				actions: pending,
				waits,
				paused: waits.some(
					({ seconds }) => seconds === undefined || seconds >= 2,
				),
				dark: black || dark,
				basis,
			}
			pending = []
			waits = []
			black = false
			return [row]
		})
		endCast.set(
			sceneId,
			new Set(
				Object.values(state.sprites).map(
					(sprite) => sprite.assetId.split('/')[0],
				),
			),
		)
		return rows
	})
	return { compiled, timeline, endCast, present }
}
