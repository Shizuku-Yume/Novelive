import { useEffect } from 'react'
import { useWorkEvent } from '../../hooks/useWorkEvents'
import { scoped } from '../../i18n'
import { type EditorPageError, toPageError } from './page-error'
import type { EditorOpening } from './types'

const t = scoped('editor')

// --- Chapter/asset change listeners ---
export function useEditorChangeListeners({
	id,
	chapterId,
	dirtyRef,
	opening,
	sceneIndex,
	setPendingRefresh,
	setError,
	setOpening,
	setDraft,
	setUndoLines,
	setProposal,
	setPreview,
	selfRevisionsRef,
}: {
	id: string
	chapterId: string | undefined
	dirtyRef: { current: boolean }
	opening: EditorOpening | undefined
	sceneIndex: number
	setPendingRefresh(value: boolean): void
	setError(error: EditorPageError | null): void
	setOpening(
		value:
			| EditorOpening
			| undefined
			| ((value: EditorOpening | undefined) => EditorOpening | undefined),
	): void
	setDraft(value: string): void
	setUndoLines(value: string[]): void
	setProposal(value: undefined): void
	setPreview(update: (value: number) => number): void
	selfRevisionsRef?: { current: Set<string> }
}) {
	// 创作端 chapter.changed 事件驱动刷新：编辑/撤销/重写应用/重做发布/提议确认
	// 任一写入路径提交后事件都会到达，替代原先只有同窗口确认卡才发出的
	// DOM CustomEvent。有未保存修改时保留草稿、提示放弃后载入新版本；
	// 干净会话直接重取快照。
	useWorkEvent('chapter.changed', id, (payload) => {
		if (!chapterId || payload.chapterId !== chapterId) return
		// 自己刚写入的 revision（保存/撤销/重做/应用重写）触发的事件不是
		// 外部修改——事件可能先于命令响应到达，那时 dirty 还是 true，
		// 不跳过就会把保存按钮永远卡在 pendingRefresh 上。
		if (payload.revision && selfRevisionsRef?.current.has(payload.revision))
			return
		if (dirtyRef.current) {
			setPendingRefresh(true)
			setError({
				text: t('章节已更新，当前修改已保留；放弃修改后加载新版本'),
			})
			return
		}
		void window.novelive
			.call('editor.snapshot', {
				workId: id,
				chapterId,
				editorId: opening?.editorId,
			})
			.promise.then((fresh) => {
				// 快照往返期间创作者可能已经开始打字：此刻再查一次脏状态，
				// 脏了就退到 pendingRefresh 流程——盲目覆盖草稿会丢掉
				// 事件到达与响应落地之间敲下的键。
				if (dirtyRef.current) {
					setPendingRefresh(true)
					setError({
						text: t('章节已更新，当前修改已保留；放弃修改后加载新版本'),
					})
					return
				}
				setOpening((value) =>
					value
						? {
								...value,
								chapter: fresh.chapter,
								settings: fresh.settings,
								settingsRevision: fresh.settingsRevision,
							}
						: value,
				)
				setDraft(fresh.chapter.scenes[sceneIndex]?.nvs ?? '')
				setUndoLines(fresh.undoLines)
				setProposal(undefined)
			})
			.catch((cause) => setError(toPageError(cause)))
	})

	// 素材替换仍沿渲染进程内部通道（重绘确认卡与编辑器同窗口）；
	// 后端 bible.changed(reason 'asset') 订阅在 bible 页，此处维持资产解引刷新。
	useEffect(() => {
		const assetChanged = (event: Event) => {
			const detail = (event as CustomEvent).detail
			if (
				typeof detail !== 'object' ||
				detail === null ||
				!('workId' in detail) ||
				!('assetId' in detail)
			)
				return
			if (detail.workId !== id) return
			const assetId = String(detail.assetId)
			void window.novelive
				.call('production.resolveAsset', { workId: id, assetId })
				.promise.then((asset) => {
					if (!asset) return
					setOpening((value) =>
						value
							? {
									...value,
									registry: {
										...value.registry,
										entries: value.registry.entries.map((entry) =>
											entry.id === assetId
												? { ...entry, path: asset.cachePath }
												: entry,
										),
									},
								}
							: value,
					)
					setPreview((value) => (value ? value + 1 : value))
				})
				.catch((cause) => setError(toPageError(cause)))
		}
		window.addEventListener('novelive:asset-changed', assetChanged)
		return () => {
			window.removeEventListener('novelive:asset-changed', assetChanged)
		}
	}, [id, setError, setOpening, setPreview])
}
