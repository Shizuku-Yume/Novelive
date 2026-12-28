import type { ScreeningFinding } from '@novelive/creator/contract'
import type { Scene } from './document'

/** Change only the two verified slot tokens; preserve aliases, spacing and all other cues. */
export function swapEntrance(scenes: Scene[], finding: ScreeningFinding) {
	const swap = finding.gaze?.swap
	if (!swap) return
	const scene = scenes.find((item) => item.sceneId === finding.sceneId)
	const line = scene?.lines.find((item) => item.id === finding.from)
	if (!scene || !line) return
	const slots = new Set<string>()
	const actions = line.actions.map((cue) => {
		const match = /^(\s*@show\s+(\S+)\s+)(left|right)(?=\s|$)/.exec(cue)
		if (!match) return cue
		const slot = match[3] === 'left' ? 'left' : 'right'
		if (match[2] !== swap[slot]) return cue
		slots.add(slot)
		return (
			match[1] +
			(slot === 'left' ? 'right' : 'left') +
			cue.slice(match[0].length)
		)
	})
	if (slots.size !== 2) return
	const lines = scene.lines.map((item) =>
		item === line ? { ...item, actions } : item,
	)
	return scenes.map((item) => (item === scene ? { ...item, lines } : item))
}
