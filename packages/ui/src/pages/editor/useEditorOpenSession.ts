import { type RefObject, useEffect } from 'react'
import { humanizeError } from '../../format/errors'
import { scoped } from '../../i18n'
import type { EditorPageError } from './page-error'
import type { EditorLineEdit, EditorOpening } from './types'

const t = scoped('editor')

export function useEditorOpenSession({
	id,
	chapterId,
	refresh,
	sceneIdParam,
	lineIdParam,
	undoEditsRef,
	setOpening,
	setError,
	setUndoLines,
	setSceneIndex,
	setProposal,
	setRedoStack,
	setEditedLineIds,
	setDraft,
	setLine,
	setPosition,
}: {
	id: string
	chapterId: string | undefined
	refresh: number
	sceneIdParam: string | null
	lineIdParam: string | null
	undoEditsRef: RefObject<{ sceneId: string; edit: EditorLineEdit }[]>
	setOpening(value: EditorOpening | undefined): void
	setError(error: EditorPageError | null): void
	setUndoLines(value: string[]): void
	setSceneIndex(value: number): void
	setProposal(value: undefined): void
	setRedoStack(value: { sceneId: string; edit: EditorLineEdit }[]): void
	setEditedLineIds(value: ReadonlySet<string>): void
	setDraft(value: string): void
	setLine(value: number): void
	setPosition(
		update: (prev: { line: number; key: number }) => {
			line: number
			key: number
		},
	): void
}) {
	// biome-ignore lint/correctness/useExhaustiveDependencies: 外部应用差异后重开编辑会话
	useEffect(() => {
		// 章节 id 还没解析出来（章节清单未返回）时先不打开。
		if (!chapterId) return
		let disposed = false
		let opened: EditorOpening | undefined
		setOpening(undefined)
		setError(null)
		setUndoLines([])
		setSceneIndex(0)
		setProposal(undefined)
		undoEditsRef.current = []
		setRedoStack([])
		setEditedLineIds(new Set())
		// 清理路径：会话随章节切换/卸载结束，close 失败不代表编辑数据有误
		// （主错误已经在打开/编辑路径上传播），只需留下日志。
		const close = (value: EditorOpening) =>
			window.novelive
				.call('editor.close', {
					workId: id,
					chapterId,
					editorId: value.editorId,
				})
				.promise.catch((error: unknown) => {
					console.error('novelive: unable to close editor session', error)
				})
		void window.novelive
			.call('editor.open', { workId: id, chapterId })
			.promise.then((value) => {
				opened = value
				if (disposed) {
					void close(value)
					return
				}
				setOpening(value)
				// Deep link: find target scene from sceneId param
				const targetSceneIdx = sceneIdParam
					? Math.max(
							value.chapter.scenes.findIndex((s) => s.sceneId === sceneIdParam),
							0,
						)
					: 0
				const targetNvs = value.chapter.scenes[targetSceneIdx]?.nvs ?? ''
				// Deep link: find target line from lineId param
				let targetLine = 1
				if (lineIdParam) {
					const rows = targetNvs.split(/\r\n?|\n/)
					for (const [idx, row] of rows.entries()) {
						if (row.match(/ #([0-9a-f]{4})\s*$/)?.[1] === lineIdParam) {
							targetLine = idx + 1
							break
						}
					}
				}
				if (targetLine === 1) {
					const firstSentence =
						(targetNvs
							.split(/\r\n?|\n/)
							.findIndex((row) => / #[0-9a-f]{4}\s*$/.test(row)) ?? -1) + 1
					targetLine = firstSentence || 1
				}
				setSceneIndex(targetSceneIdx)
				setDraft(targetNvs)
				setLine(targetLine)
				setPosition((prev) => ({ line: targetLine, key: prev.key + 1 }))
			})
			.catch((cause) => {
				if (!disposed) {
					const humanized = humanizeError(cause)
					const generic = humanizeError(undefined).message
					setError({
						text:
							humanized.message === generic
								? t('无法打开编辑器')
								: humanized.message,
						detail: humanized.detail,
					})
				}
			})
		return () => {
			disposed = true
			if (opened) void close(opened)
		}
	}, [id, chapterId, refresh])
}
