import { useEffect, useRef } from 'react'
import type { EditorOpening } from './types'

type Opening = EditorOpening
type Chapter = Opening['chapter']
type Scene = Chapter['scenes'][number]

// Deep link: react to param changes within the same chapter
export function useEditorDeepLink({
	opening,
	chapter,
	scene,
	sceneIndex,
	line,
	dirty,
	draft,
	sceneIdParam,
	lineIdParam,
	chooseScene,
	setLine,
	setPosition,
}: {
	opening: Opening | undefined
	chapter: Chapter | undefined
	scene: Scene | undefined
	sceneIndex: number
	line: number
	dirty: boolean
	draft: string
	sceneIdParam: string | null
	lineIdParam: string | null
	chooseScene(index: number, targetLine?: number): void
	setLine(value: number): void
	setPosition(
		update: (prev: { line: number; key: number }) => {
			line: number
			key: number
		},
	): void
}) {
	const deepLinkRef = useRef({ sceneIndex, line, dirty, draft, scene })
	deepLinkRef.current = { sceneIndex, line, dirty, draft, scene }
	const chooseSceneRef = useRef(chooseScene)
	chooseSceneRef.current = chooseScene
	// biome-ignore lint/correctness/useExhaustiveDependencies: state setters 是稳定引用，依赖保持与原内联效果一致
	useEffect(() => {
		if (!opening || !chapter) return
		const current = deepLinkRef.current
		if (sceneIdParam) {
			const idx = chapter.scenes.findIndex((s) => s.sceneId === sceneIdParam)
			if (idx >= 0 && idx !== current.sceneIndex) {
				if (current.dirty) return
				let targetLine: number | undefined
				if (lineIdParam) {
					const targetNvs = chapter.scenes[idx]?.nvs ?? ''
					for (const [rowIdx, row] of targetNvs.split(/\r\n?|\n/).entries()) {
						if (row.match(/ #([0-9a-f]{4})\s*$/)?.[1] === lineIdParam) {
							targetLine = rowIdx + 1
							break
						}
					}
				}
				chooseSceneRef.current(idx, targetLine)
				return
			}
		}
		if (lineIdParam && current.scene) {
			const rows = current.draft.split(/\r\n?|\n/)
			for (const [idx, row] of rows.entries()) {
				if (row.match(/ #([0-9a-f]{4})\s*$/)?.[1] === lineIdParam) {
					const targetLineNum = idx + 1
					if (targetLineNum !== current.line) {
						if (!current.dirty) {
							setLine(targetLineNum)
							setPosition((prev) => ({
								line: targetLineNum,
								key: prev.key + 1,
							}))
						}
					}
					break
				}
			}
		}
	}, [sceneIdParam, lineIdParam, opening, chapter])
}
