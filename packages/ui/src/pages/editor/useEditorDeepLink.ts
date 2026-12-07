import { useEffect, useRef } from 'react'
import { buildParagraphFirstLine } from './scene-assets'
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
	paragraphParam,
	chooseScene,
	setLine,
	setPosition,
	setSource,
	setFocusParagraphId,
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
	paragraphParam: string | null
	chooseScene(index: number, targetLine?: number): void
	setLine(value: number): void
	setPosition(
		update: (prev: { line: number; key: number }) => {
			line: number
			key: number
		},
	): void
	setSource(value: boolean | ((v: boolean) => boolean)): void
	setFocusParagraphId(value: string | undefined): void
}) {
	const deepLinkRef = useRef({ sceneIndex, line, dirty, draft, scene })
	deepLinkRef.current = { sceneIndex, line, dirty, draft, scene }
	const chooseSceneRef = useRef(chooseScene)
	chooseSceneRef.current = chooseScene
	useEffect(() => {
		if (!opening || !chapter) return
		const current = deepLinkRef.current

		// ?paragraph=<id>：设定集/运行记录的原文弹层深链——
		// 切到包含该段的场景、跳到该段首句、打开原文面板并定位段落。
		if (paragraphParam) {
			const targetSceneIdx = chapter.scenes.findIndex((item) =>
				item.sourceIds.includes(paragraphParam),
			)
			if (targetSceneIdx >= 0) {
				const targetScene = chapter.scenes[targetSceneIdx]
				const firstLine = buildParagraphFirstLine(
					targetScene.nvs,
					targetScene.sourceIds,
				)[paragraphParam]
				setSource(true)
				setFocusParagraphId(paragraphParam)
				if (targetSceneIdx !== current.sceneIndex) {
					if (current.dirty) return
					chooseSceneRef.current(targetSceneIdx, firstLine)
					return
				}
				if (firstLine && firstLine !== current.line) {
					setLine(firstLine)
					setPosition((prev) => ({ line: firstLine, key: prev.key + 1 }))
				}
				return
			}
		}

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
	}, [
		sceneIdParam,
		lineIdParam,
		paragraphParam,
		opening,
		chapter,
		setLine,
		setPosition,
		setSource,
		setFocusParagraphId,
	])
}
