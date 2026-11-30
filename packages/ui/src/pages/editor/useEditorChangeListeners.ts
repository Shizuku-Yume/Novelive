import { useEffect } from 'react'
import { scoped } from '../../i18n'
import type { EditorPageError } from './page-error'
import type { EditorChapter, EditorOpening } from './types'

const t = scoped('editor')

// --- Chapter/asset change listeners ---
export function useEditorChangeListeners({
	id,
	chapterId,
	dirty,
	opening,
	sceneIndex,
	setPendingRefresh,
	setError,
	setOpening,
	setDraft,
	setUndoLines,
	setProposal,
	setRefresh,
	setPreview,
}: {
	id: string
	chapterId: string | undefined
	dirty: boolean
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
	setRefresh(update: (value: number) => number): void
	setPreview(update: (value: number) => number): void
}) {
	// biome-ignore lint/correctness/useExhaustiveDependencies: state setters 是稳定引用，依赖保持与原内联效果一致
	useEffect(() => {
		if (!chapterId) return
		const changed = (event: Event) => {
			const { workId, chapterId: changedChapter } = (event as CustomEvent)
				.detail
			if (workId === id && changedChapter === chapterId) {
				if (dirty) {
					setPendingRefresh(true)
					setError({
						text: t('章节已更新，当前修改已保留；放弃修改后加载新版本'),
					})
				} else
					void window.novelive
						.call('editor.snapshot', {
							workId: id,
							chapterId,
							editorId: opening?.editorId,
						})
						.promise.then((fresh) => {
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
						.catch(() => setRefresh((value) => value + 1))
			}
		}
		const assetChanged = (event: Event) => {
			const { workId, assetId } = (event as CustomEvent).detail as {
				workId: string
				assetId: string
			}
			if (workId !== id) return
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
				.catch(() => {})
		}
		window.addEventListener('novelive:chapter-changed', changed)
		window.addEventListener('novelive:asset-changed', assetChanged)
		return () => {
			window.removeEventListener('novelive:chapter-changed', changed)
			window.removeEventListener('novelive:asset-changed', assetChanged)
		}
	}, [id, chapterId, dirty, opening, sceneIndex])
}
