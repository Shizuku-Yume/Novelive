import { useEffect } from 'react'
import { scoped } from '../../i18n'
import type { EditorOpening, EditorPageOutlet } from './types'
import type { SentenceLine } from './sentence-lines'

const t = scoped('editor')

type Scene = EditorOpening['chapter']['scenes'][number]

// --- Agent integration ---
export function useEditorAgentSync({
	outlet,
	scene,
	chapterId,
	activeSentence,
	activeSentenceIdx,
	currentChapterIndex,
	sceneDisplay,
}: {
	outlet: EditorPageOutlet | undefined
	scene: Scene | undefined
	chapterId: string | undefined
	activeSentence: SentenceLine | undefined
	activeSentenceIdx: number
	currentChapterIndex: number
	sceneDisplay: string
}) {
	useEffect(() => {
		if (scene && chapterId)
			outlet?.setAgentPosition?.({
				kind: 'editor',
				chapterId,
				sceneId: scene.sceneId,
				sourceIds: scene.sourceIds,
			})
		return () => outlet?.setAgentPosition?.(undefined)
	}, [scene, chapterId, outlet])

	useEffect(() => {
		if (scene && activeSentence) {
			outlet?.setAgentContext?.(
				t('第 {{chapter}} 章 · {{scene}} · 第 {{sentence}} 句', {
					chapter: currentChapterIndex || 1,
					scene: sceneDisplay,
					sentence: activeSentenceIdx + 1,
				}),
			)
		}
		return () => outlet?.setAgentContext?.(null)
	}, [
		scene,
		activeSentence,
		activeSentenceIdx,
		currentChapterIndex,
		sceneDisplay,
		outlet,
	])
}
