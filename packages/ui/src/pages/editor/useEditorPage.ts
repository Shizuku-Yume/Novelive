import type { RewriteProposal } from '@novelive/creator/contract'
import { useEffect, useMemo, useRef, useState } from 'react'
import { useOutletContext, useParams, useSearchParams } from 'react-router-dom'
import { useToast } from '../../components/Toast'
import { formatSceneLabel } from '../../format/chapter'
import { scoped } from '../../i18n'
import type { EditorPageError } from './page-error'
import { lineExpression, stageSnapshotAtLine } from './scene-assets'
import {
	parseSentenceLines,
	type SentenceLine,
	updateSentenceLine,
} from './sentence-lines'
import type { EditorLineEdit, EditorOpening, EditorPageOutlet } from './types'
import { useEditorActions } from './useEditorActions'
import { useEditorAgentSync } from './useEditorAgentSync'
import { useEditorAssetInfo } from './useEditorAssetInfo'
import { useEditorChangeListeners } from './useEditorChangeListeners'
import { useEditorDeepLink } from './useEditorDeepLink'
import { useEditorOpenSession } from './useEditorOpenSession'
import { useEditorPreview } from './useEditorPreview'
import { useEditorShortcuts } from './useEditorShortcuts'
import { useEditorWorkInfo } from './useEditorWorkInfo'

const t = scoped('editor')

export function useEditorPage() {
	const { id = '' } = useParams()
	const outlet = useOutletContext<EditorPageOutlet>()
	const [params, setParams] = useSearchParams()
	const chapterIdParam = params.get('chapterId')
	const sceneIdParam = params.get('sceneId')
	const lineIdParam = params.get('lineId')
	const toast = useToast()

	const [opening, setOpening] = useState<EditorOpening>()
	const [sceneIndex, setSceneIndex] = useState(0)
	const [draft, setDraft] = useState('')
	const [line, setLine] = useState(1)
	const [position, setPosition] = useState({ line: 1, key: 0 })
	const [source, setSource] = useState(false)
	const [rewriteOpen, setRewriteOpen] = useState(false)
	const rewriteRequest = useRef(0)
	const [error, setError] = useState<EditorPageError | null>(null)
	const [busy, setBusy] = useState(false)
	const [undoLines, setUndoLines] = useState<string[]>([])
	const [instruction, setInstruction] = useState('')
	const [proposal, setProposal] = useState<RewriteProposal>()
	const [selected, setSelected] = useState<string[]>([])
	const [insert, setInsert] = useState<{
		before: string
		after: string
		key: number
	}>()
	const [preview, setPreview] = useState(0)
	const [paused, setPaused] = useState(false)
	const previewStartLineRef = useRef(1)
	const liveBeatLineRef = useRef(1)
	const [refresh, setRefresh] = useState(0)
	const [pendingRefresh, setPendingRefresh] = useState(false)
	const [advancedMode, setAdvancedMode] = useState(false)
	const [historyOpen, setHistoryOpen] = useState(false)
	const [rulesOpen, setRulesOpen] = useState(false)
	const [regeneratingTarget, setRegeneratingTarget] = useState<
		'bg' | 'portrait' | null
	>(null)
	const [rewriteSourceParagraph, setRewriteSourceParagraph] = useState<
		{ id: string; text: string } | undefined
	>()
	const [sourceAskParagraph, setSourceAskParagraph] = useState<{
		id: string
		text: string
	} | null>(null)
	const [sourceAskInstruction, setSourceAskInstruction] = useState('')
	const undoEditsRef = useRef<{ sceneId: string; edit: EditorLineEdit }[]>([])
	const [redoStack, setRedoStack] = useState<
		{ sceneId: string; edit: EditorLineEdit }[]
	>([])
	const [editedLineIds, setEditedLineIds] = useState<ReadonlySet<string>>(
		new Set(),
	)

	const { workEyebrow, workVolumeId, workChapters } = useEditorWorkInfo({
		id,
		chapterIdParam,
		setError,
		toast,
	})

	// 没有章节参数时退回作品的第一章；深层链接的章节优先。
	const chapterId = chapterIdParam ?? workChapters?.[0]?.chapterId

	const chapter = opening?.chapter
	const scene = chapter?.scenes[sceneIndex]
	const dirty =
		!!scene &&
		draft.replace(/\r\n?/g, '\n') !== scene.nvs.replace(/\r\n?/g, '\n')
	const sentences = useMemo(() => parseSentenceLines(draft), [draft])
	const expression = useMemo(
		() =>
			opening && chapter && scene
				? lineExpression(chapter.scenes, sceneIndex, line, {
						paragraphIds: chapter.paragraphs.map((p) => p.id),
						assets: opening.registry.entries,
						speakers: Object.keys(opening.speakerNames),
						customMarks: Object.keys(opening.settings.customMarks),
					})
				: undefined,
		[opening, chapter, scene, sceneIndex, line],
	)

	const snapshot = useMemo(
		() =>
			opening && chapter && scene
				? stageSnapshotAtLine(
						chapter.scenes.map((s, idx) =>
							idx === sceneIndex ? { ...s, nvs: draft } : s,
						),
						sceneIndex,
						line,
						{
							paragraphIds: chapter.paragraphs.map((p) => p.id),
							assets: opening.registry.entries,
							speakers: Object.keys(opening.speakerNames),
							customMarks: Object.keys(opening.settings.customMarks),
						},
					)
				: { sceneTitle: '', cast: [], paragraphFirstLine: {} },
		[opening, chapter, scene, sceneIndex, draft, line],
	)

	const activeSentence =
		sentences.find((s) => s.lineNumber === line) ?? sentences[0]
	const activeSentenceIdx = activeSentence
		? sentences.findIndex((s) => s.lineNumber === activeSentence.lineNumber)
		: -1

	const currentChapterIndex =
		workChapters?.find((c) => c.chapterId === chapterId)?.index ?? 0

	const sceneOrdinal = formatSceneLabel(sceneIndex + 1)
	const sceneDisplay = snapshot.sceneTitle || sceneOrdinal

	const { assetInfo, assetInfoRef } = useEditorAssetInfo({
		id,
		workVolumeId,
		opening,
		setError,
	})

	useEditorAgentSync({
		outlet,
		scene,
		chapterId,
		activeSentence,
		activeSentenceIdx,
		currentChapterIndex,
		sceneDisplay,
	})

	function selectSentenceLine(nextLine: number) {
		if (dirty && nextLine !== line) {
			setError({ text: t('请先保存或放弃当前修改') })
			return
		}
		setError(null)
		setLine(nextLine)
		setPosition((value) => ({ line: nextLine, key: value.key + 1 }))
	}

	function handleAskAgent(sentence: SentenceLine) {
		if (dirty && sentence.lineNumber !== line) {
			setError({ text: t('请先保存或放弃当前修改') })
			return
		}
		selectSentenceLine(sentence.lineNumber)
		if (scene && chapterId) {
			outlet?.setAgentPosition?.({
				kind: 'editor',
				chapterId,
				sceneId: scene.sceneId,
				sourceIds: scene.sourceIds,
			})
			outlet?.setAgentContext?.(
				t('第 {{chapter}} 章 · {{scene}} · 第 {{sentence}} 句', {
					chapter: currentChapterIndex || 1,
					scene: sceneDisplay,
					sentence:
						sentences.findIndex((s) => s.lineNumber === sentence.lineNumber) +
						1,
				}),
			)
		}
		if (outlet?.openAgent) {
			outlet.openAgent()
		} else if (
			!document.querySelector('[role="complementary"][aria-label="Agent"]')
		) {
			window.dispatchEvent(
				new KeyboardEvent('keydown', {
					key: 'j',
					ctrlKey: true,
					bubbles: true,
				}),
			)
		}
	}

	useEditorChangeListeners({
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
		setPreview,
	})

	const stage = useRef<HTMLDivElement>(null)
	const stageBox = useRef<HTMLElement>(null)
	const sourceViewport = useRef<HTMLDivElement>(null)

	useEditorOpenSession({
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
	})

	function stopPreview() {
		setPreview(0)
		setPaused(false)
	}

	function chooseScene(index: number, targetLine?: number) {
		if (busy) return
		if (dirty) {
			setError({ text: t('请先保存或放弃当前修改') })
			return
		}
		stopPreview()
		setSceneIndex(index)
		setDraft(chapter?.scenes[index]?.nvs ?? '')
		const foundIndex =
			chapter?.scenes[index]?.nvs
				.split(/\r\n?|\n/)
				.findIndex((value) => / #[0-9a-f]{4}\s*$/.test(value)) ?? -1
		const nextLine = targetLine ?? (foundIndex >= 0 ? foundIndex + 1 : 1)
		setPosition((value) => ({ line: nextLine, key: value.key + 1 }))
		setLine(nextLine)
		setProposal(undefined)
		previewStartLineRef.current = nextLine
		liveBeatLineRef.current = nextLine
	}

	useEditorDeepLink({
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
	})

	const {
		accept,
		run,
		target,
		save,
		discard,
		undo,
		redo,
		changeExpression,
		generateRewrite,
		applyRewrite,
		closeRewrite,
	} = useEditorActions({
		id,
		chapterId,
		opening,
		chapter,
		scene,
		sceneIndex,
		draft,
		dirty,
		busy,
		undoLines,
		redoStack,
		expression,
		instruction,
		proposal,
		selected,
		pendingRefresh,
		rewriteSourceParagraph,
		rewriteRequest,
		undoEditsRef,
		toast,
		setOpening,
		setDraft,
		setProposal,
		setBusy,
		setError,
		setUndoLines,
		setRedoStack,
		setEditedLineIds,
		setPendingRefresh,
		setRefresh,
		setSelected,
		setRewriteOpen,
		setRewriteSourceParagraph,
	})

	useEditorPreview({
		preview,
		paused,
		opening,
		scene,
		sceneIndex,
		draft,
		stageRef: stage,
		previewStartLineRef,
		liveBeatLineRef,
		assetInfoRef,
		setError,
	})

	const hasScene = !!scene
	useEffect(() => {
		const box = stageBox.current
		if (!box || !hasScene) return
		const syncScale = () =>
			box.style.setProperty(
				'--editor-stage-scale',
				String(box.clientWidth / 960),
			)
		syncScale()
		const observer = new ResizeObserver(syncScale)
		observer.observe(box)
		return () => observer.disconnect()
	}, [hasScene])

	useEditorShortcuts({
		preview,
		rewriteOpen,
		historyOpen,
		rulesOpen,
		sourceAskOpen: !!sourceAskParagraph,
		advancedMode,
		busy,
		sentences,
		line,
		stopPreview,
		undo,
		redo,
		selectSentenceLine,
	})

	function updateSentence(
		lineNumber: number,
		patch: { text?: string; displayAs?: string },
	) {
		setDraft((current) => updateSentenceLine(current, lineNumber, patch))
	}

	// 章节清单未返回时先用打开中的章节占位，选择器不闪空。
	const listed = (workChapters ?? []).filter(
		(item) => item.published || item.chapterId === chapterId,
	)
	const chapters: { chapterId: string; index: number; title?: string }[] =
		chapterId === undefined ||
		listed.some((item) => item.chapterId === chapterId)
			? listed.map((item) =>
					item.chapterId === chapterId
						? { ...item, title: item.title ?? chapter?.title }
						: item,
				)
			: [...listed, { chapterId, index: 0, title: chapter?.title }]

	const chooseChapter = (value: string) =>
		setParams((current) => {
			const next = new URLSearchParams(current)
			next.set('chapterId', value)
			next.delete('sceneId')
			next.delete('lineId')
			return next
		})

	// Active portrait for SceneImages
	const speakingCastMember = activeSentence?.speaker
		? snapshot.cast.find((m) => m.charId === activeSentence.speaker)
		: undefined
	const activePortraitId =
		speakingCastMember?.assetId ?? snapshot.cast[0]?.assetId

	const rewriting = rewriteOpen || !!proposal

	return {
		id,
		workEyebrow,
		workChapters,
		chapterId,
		chapterIdParam,
		opening,
		setOpening,
		chapter,
		scene,
		sceneIndex,
		draft,
		setDraft,
		line,
		setLine,
		position,
		setPosition,
		source,
		setSource,
		rewriteOpen,
		setRewriteOpen,
		rewriteRequest,
		error,
		setError,
		busy,
		undoLines,
		redoStack,
		instruction,
		setInstruction,
		proposal,
		setProposal,
		selected,
		setSelected,
		insert,
		setInsert,
		preview,
		setPreview,
		paused,
		setPaused,
		previewStartLineRef,
		liveBeatLineRef,
		pendingRefresh,
		advancedMode,
		setAdvancedMode,
		historyOpen,
		setHistoryOpen,
		rulesOpen,
		setRulesOpen,
		regeneratingTarget,
		setRegeneratingTarget,
		rewriteSourceParagraph,
		setRewriteSourceParagraph,
		sourceAskParagraph,
		setSourceAskParagraph,
		sourceAskInstruction,
		setSourceAskInstruction,
		editedLineIds,
		dirty,
		sentences,
		expression,
		snapshot,
		activeSentence,
		currentChapterIndex,
		sceneDisplay,
		assetInfo,
		stage,
		stageBox,
		sourceViewport,
		target,
		accept,
		run,
		chooseScene,
		chooseChapter,
		chapters,
		save,
		discard,
		undo,
		redo,
		stopPreview,
		changeExpression,
		selectSentenceLine,
		updateSentence,
		generateRewrite,
		applyRewrite,
		closeRewrite,
		handleAskAgent,
		activePortraitId,
		rewriting,
		toast,
	}
}
