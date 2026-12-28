import { lineText, type Scene } from './document'

// Compare the two saved scripts in playback order, not the order of draft edits.
// Stage directions belong to the sentence that follows them; waits aren't anchors.
export function firstChange(before: Scene[], after: Scene[]) {
	let previousScene: string | undefined
	let previousSentence: string | undefined
	let changed = false
	for (const [i, scene] of after.entries()) {
		const old = before[i]
		changed ||=
			old?.sceneId !== scene.sceneId ||
			JSON.stringify(old.audio) !== JSON.stringify(scene.audio)
		for (const [j, line] of scene.lines.entries()) {
			const prior = old?.lines[j]
			changed ||=
				!prior ||
				lineText(prior).trim() !== lineText(line).trim() ||
				prior.actions.join('\n').trim() !== line.actions.join('\n').trim()
			if (line.kind === 'wait') continue
			if (changed) return { sceneId: scene.sceneId, sentenceId: line.id }
			previousScene = scene.sceneId
			previousSentence = line.id
		}
		// If the last line was deleted, stay in its scene if possible.
		changed ||=
			old?.lines.length !== scene.lines.length ||
			old.suffix.join('\n').trim() !== scene.suffix.join('\n').trim()
		if (changed && previousScene === scene.sceneId) break
	}
	if (
		(changed || before.length > after.length) &&
		previousScene &&
		previousSentence
	)
		return { sceneId: previousScene, sentenceId: previousSentence }
}
