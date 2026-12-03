import { type RefObject, useEffect } from 'react'
import { humanizeError } from '../../format/errors'
import { scoped } from '../../i18n'
import { type EditorPageError, toPageError } from './page-error'
import type { EditorLineEdit, EditorOpening } from './types'

const t = scoped('editor')

export function useEditorOpenSession({
	id,
	chapterId,
	refresh,
	sceneIdParam,
	lineIdParam,
	dirtyRef,
	draftTextRef,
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
	dirtyRef: { current: boolean }
	draftTextRef: { current: string }
	undoEditsRef: RefObject<{ sceneId: string; edit: EditorLineEdit }[][]>
	setOpening(value: EditorOpening | undefined): void
	setError(error: EditorPageError | null): void
	setUndoLines(value: string[]): void
	setSceneIndex(value: number): void
	setProposal(value: undefined): void
	setRedoStack(value: { sceneId: string; edit: EditorLineEdit }[][]): void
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
		// 在重置序列之前抓住当前草稿：创作端重启触发的重开会重建会话，
		// 但未保存的修改不因此作废。只有真正脏的时候才有东西值得保留。
		const preservedDraft = dirtyRef.current ? draftTextRef.current : undefined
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
				// 跨会话撤销（ED-6）：后端打开时已从历史重建 undo 栈，
				// 按钮不再是「这次打开内才记得」的黑箱。
				setUndoLines(value.undoLines ? [...value.undoLines] : [])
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
				// 创作端重启重开（IPC-10）：重启不使草稿失效——后端按重新加载的
				// 版本重建会话，保存仍然成立。重开前若有未保存修改，恢复草稿
				// 文本而不是用旧快照覆盖，创作者一个字也不会丢。
				setDraft(preservedDraft !== undefined ? preservedDraft : targetNvs)
				setLine(targetLine)
				setPosition((prev) => ({ line: targetLine, key: prev.key + 1 }))
			})
			.catch((cause) => {
				if (!disposed) {
					// toPageError 保留后端错误码：unpublished 决定页面是走
					// 「本章尚未制作完成」空态（带制作页链接）还是通用错误条。
					const pageError = toPageError(cause)
					const generic = humanizeError(undefined).message
					setError({
						...pageError,
						text:
							pageError.text === generic ? t('无法打开编辑器') : pageError.text,
					})
				}
			})
		return () => {
			disposed = true
			if (opened) void close(opened)
		}
	}, [id, chapterId, refresh])
}
