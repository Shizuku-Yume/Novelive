import type { CommandOutput } from '@novelive/creator/contract'
import { compileScript } from '@novelive/format/script'
import { mountMinimalPlayer } from '@novelive/player'
import { type RefObject, useEffect } from 'react'
import type { AssetLabelInfo } from '../../format/asset'
import { humanizeError } from '../../format/errors'
import { scoped } from '../../i18n'
import { humanizeDiagnostics, rawDiagnosticsText } from './diagnostics'
import { LocalizedError } from './page-error'

const t = scoped('editor')

type Opening = CommandOutput<'editor.open'>

export interface EditorPreviewParams {
	preview: number
	paused: boolean
	opening: Opening | undefined
	scene: Opening['chapter']['scenes'][number] | undefined
	sceneIndex: number
	draft: string
	stageRef: RefObject<HTMLDivElement | null>
	previewStartLineRef: RefObject<number>
	liveBeatLineRef: RefObject<number>
	assetInfoRef: RefObject<AssetLabelInfo>
	setError(error: { text: string; detail?: string } | null): void
}

// --- Preview ---
export function useEditorPreview({
	preview,
	paused,
	opening,
	scene,
	sceneIndex,
	draft,
	stageRef,
	previewStartLineRef,
	liveBeatLineRef,
	assetInfoRef,
	setError,
}: EditorPreviewParams) {
	useEffect(() => {
		const stage = stageRef.current
		if (!preview || paused || !opening || !stage || !scene) return
		const abort = new AbortController()
		const script = opening.chapter.scenes
			.map((item, index) => (index === sceneIndex ? draft : item.nvs))
			.join('\n\n')
		const result = compileScript(script, {
			paragraphIds: opening.chapter.paragraphs.map((p) => p.id),
			sceneIds: opening.chapter.scenes.map((s) => s.sceneId),
			assets: opening.registry.entries,
			speakers: Object.keys(opening.speakerNames),
			customMarks: Object.keys(opening.settings.customMarks),
		})
		if (!result.ok) {
			setError({
				text: humanizeDiagnostics(result.diagnostics, {
					speakerNames: opening.speakerNames,
					assetInfo: assetInfoRef.current,
				}),
				detail: rawDiagnosticsText(result.diagnostics),
			})
			return
		}
		const current = result.scenes[sceneIndex]
		if (!current) return
		const offset = opening.chapter.scenes
			.slice(0, sceneIndex)
			.reduce((sum, item) => sum + item.nvs.split(/\r\n?|\n/).length + 1, 0)
		const startLine = previewStartLineRef.current
		const index = current.beats.findIndex(
			(beat) => beat.line && beat.line.line >= startLine + offset,
		)
		if (index < 0) {
			setError({ text: t('当前位置之后没有可预览的句子') })
			return
		}
		const beats = current.beats.slice(index)
		const initialActions = [
			...result.scenes
				.slice(0, sceneIndex)
				.flatMap((item) => item.beats.flatMap((beat) => beat.actions)),
			...current.beats.slice(0, index).flatMap((beat) => beat.actions),
		]
		const paths = new Map(
			opening.registry.entries.map((entry) => [entry.id, entry.path]),
		)
		const fail = (cause?: unknown) => {
			if (abort.signal.aborted) return
			const detail =
				cause !== undefined ? humanizeError(cause).detail : undefined
			setError({
				text: t('无法加载舞台素材'),
				...(detail ? { detail } : {}),
			})
		}
		void mountMinimalPlayer(
			stage,
			[{ ...current, beats }, ...result.scenes.slice(sceneIndex + 1)],
			{
				resolveAsset: (asset) => {
					const path = paths.get(asset)
					if (!path) throw new LocalizedError(t('找不到素材'))
					return window.novelive.resourceUrl(path)
				},
			},
			abort.signal,
			fail,
			opening.speakerNames,
			(beat) => {
				if (beat?.line && beat.line.line > offset) {
					const localLine = beat.line.line - offset
					if (localLine >= 1 && localLine <= draft.split(/\r\n?|\n/).length)
						liveBeatLineRef.current = localLine
				}
			},
			{
				customMarks: opening.settings.customMarks,
				initialActions,
				endText: t('本章结束'),
				// 预览中素材缺失同样按占位降级继续播放；原因沿既有的预览错误态呈现。
				onAssetFailure: fail,
			},
		).catch(fail)
		return () => abort.abort()
	}, [
		preview,
		paused,
		opening,
		scene,
		sceneIndex,
		draft,
		stageRef,
		previewStartLineRef,
		liveBeatLineRef,
		assetInfoRef,
		setError,
	])
}
