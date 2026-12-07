import type { PendingResult, RewriteProposal } from '@novelive/creator/contract'
import { commandError } from '@novelive/creator/contract'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useOutletContext, useParams, useSearchParams } from 'react-router-dom'
import { useToast } from '../../components/Toast'
import { formatSceneLabel } from '../../format/chapter'
import { scoped } from '../../i18n'
import { type EditorPageError, toPageError } from './page-error'
import { lineExpression, stageSnapshotAtLine } from './scene-assets'
import {
	parseSentenceLines,
	type SentenceLine,
	updateSentenceLine,
} from './sentence-lines'
import type { EditorLineEdit, EditorOpening, EditorPageOutlet } from './types'
import { type EditorCompare, useEditorActions } from './useEditorActions'
import { useEditorAgentSync } from './useEditorAgentSync'
import { useEditorAssetInfo } from './useEditorAssetInfo'
import { useEditorChangeListeners } from './useEditorChangeListeners'
import { useEditorDeepLink } from './useEditorDeepLink'
import { useEditorOpenSession } from './useEditorOpenSession'
import { useEditorPreview } from './useEditorPreview'
import { useEditorProductionLock } from './useEditorProductionLock'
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
	const paragraphParam = params.get('paragraph')
	const toast = useToast()

	const [opening, setOpening] = useState<EditorOpening>()
	const [sceneIndex, setSceneIndex] = useState(0)
	const [draft, setDraft] = useState('')
	const [line, setLine] = useState(1)
	const [position, setPosition] = useState({ line: 1, key: 0 })
	const [source, setSource] = useState(false)
	const [rewriteOpen, setRewriteOpen] = useState(false)
	const rewriteRequest = useRef(0)
	// 重写运行中的 IPC 句柄：停止/关闭经它取消后端写入（ED-5）。
	const rewriteCall = useRef<{ cancel(): void } | null>(null)
	// 重写进度（action.progress）：轮次/tokens/开始时间，无事件时只剩计时。
	const [rewriteProgress, setRewriteProgress] = useState<{
		turns: number
		tokens: number
		startedAt: string
	} | null>(null)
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
	const [compare, setCompare] = useState<EditorCompare | undefined>()
	// 自己写入的 revision 集合（ED-7/ED-13 竞态修复）：保存/撤销/重写在
	// 后端提交后触发 chapter.changed 广播，事件可能先于命令响应到达——
	// 不能把自己刚写的版本当成「外部修改」。accept 时记录，监听器跳过。
	const selfRevisionsRef = useRef<Set<string>>(new Set())
	const [sourceAskParagraph, setSourceAskParagraph] = useState<{
		id: string
		text: string
	} | null>(null)
	const [sourceAskInstruction, setSourceAskInstruction] = useState('')
	const undoEditsRef = useRef<{ sceneId: string; edit: EditorLineEdit }[][]>([])
	const [redoStack, setRedoStack] = useState<
		{ sceneId: string; edit: EditorLineEdit }[][]
	>([])
	const [editedLineIds, setEditedLineIds] = useState<ReadonlySet<string>>(
		new Set(),
	)
	// 窄容器（<1100px）下右轨收入抽屉的开关；深链段落定位的一次性焦点。
	const [railDrawerOpen, setRailDrawerOpen] = useState(false)
	const [focusParagraphId, setFocusParagraphId] = useState<string | undefined>()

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
	// dirty 的活镜像：chapter.changed 的快照往返之间创作者可能继续打字，
	// 监听器在响应落地时必须读到当下的脏状态而不是事件到达时的闭包值。
	const dirtyRef = useRef(dirty)
	dirtyRef.current = dirty
	// 草稿文本的活镜像：创作端重启重开会话时按它恢复未保存的修改。
	const draftTextRef = useRef(draft)
	draftTextRef.current = draft

	// 结构共享：草稿重解析时未改动的句子行保留原对象身份，
	// 否则 SentenceList 的 memo 行在每个按键上全部失效重渲染。
	const sentencesRef = useRef<SentenceLine[]>([])
	const sentences = useMemo(() => {
		const parsed = parseSentenceLines(draft)
		// 按行号分桶上一轮的句子对象：桶是本次新建的数组，
		// 可以安全 splice；绝不改动上一轮返回给 memo 消费者的数组本体。
		const byLine = new Map<number, SentenceLine[]>()
		for (const item of sentencesRef.current) {
			const bucket = byLine.get(item.lineNumber)
			if (bucket) bucket.push(item)
			else byLine.set(item.lineNumber, [item])
		}
		const merged = parsed.map((line) => {
			const bucket = byLine.get(line.lineNumber)
			if (!bucket) return line
			const at = bucket.findIndex((item) => item.raw === line.raw)
			if (at < 0) return line
			const [found] = bucket.splice(at, 1)
			return found as SentenceLine
		})
		return merged
	}, [draft])
	// useMemo 必须纯净（StrictMode 双重求值/并发丢弃都要求无副作用）：
	// 已提交值的镜像放进 effect 里写——未被提交的中间合并结果绝不进 ref。
	useEffect(() => {
		sentencesRef.current = sentences
	}, [sentences])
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

	const selectSentenceLine = useCallback((nextLine: number) => {
		// 多行保存（ED-3）：每句的修改都在草稿文本里，切换当前句不丢
		// 任何内容——两句改完一起保存正是一个批次。只有切场景/章节
		// （会重载草稿）才要求先保存或放弃。
		setError(null)
		setLine(nextLine)
		setPosition((value) => ({ line: nextLine, key: value.key + 1 }))
	}, [])

	// 状态探针镜像：回调本身用 useCallback 固定引用（memo 行的
	// 问 Agent 按钮），点击时读的是当下状态而不是挂载时的闭包。
	const askProbeRef = useRef({
		dirty,
		line,
		scene,
		chapterId,
		outlet,
		currentChapterIndex,
		sceneDisplay,
		sentences,
	})
	askProbeRef.current = {
		dirty,
		line,
		scene,
		chapterId,
		outlet,
		currentChapterIndex,
		sceneDisplay,
		sentences,
	}

	const handleAskAgent = useCallback(
		(sentence: SentenceLine) => {
			const probe = askProbeRef.current
			if (probe.dirty && sentence.lineNumber !== probe.line) {
				setError({ text: t('请先保存或放弃当前修改') })
				return
			}
			selectSentenceLine(sentence.lineNumber)
			if (probe.scene && probe.chapterId) {
				probe.outlet?.setAgentPosition?.({
					kind: 'editor',
					chapterId: probe.chapterId,
					sceneId: probe.scene.sceneId,
					sourceIds: probe.scene.sourceIds,
				})
				probe.outlet?.setAgentContext?.(
					t('第 {{chapter}} 章 · {{scene}} · 第 {{sentence}} 句', {
						chapter: probe.currentChapterIndex || 1,
						scene: probe.sceneDisplay,
						sentence:
							probe.sentences.findIndex(
								(s) => s.lineNumber === sentence.lineNumber,
							) + 1,
					}),
				)
			}
			if (probe.outlet?.openAgent) {
				probe.outlet.openAgent()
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
		},
		[selectSentenceLine],
	)

	useEditorChangeListeners({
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
	})

	// 创作端重启后重开编辑会话（IPC-10）：refresh 递增触发 open 流程重跑，
	// 历史抽屉与素材信息随 opening 一并重建。
	useEffect(() => {
		return window.novelive.on('creator.ready', () =>
			setRefresh((value) => value + 1),
		)
	}, [])

	// 重写进度（IPC-01）：writer 运行的 request 事件经 action.progress 流回
	// 轮次与 tokens；事件只在重写对话框打开且尚无结果时才有意义。
	const rewritingBusy = rewriteOpen && !proposal
	useEffect(() => {
		if (!rewritingBusy) {
			setRewriteProgress(null)
			return
		}
		setRewriteProgress({
			turns: 0,
			tokens: 0,
			startedAt: new Date().toISOString(),
		})
		return window.novelive.on('event', (envelope) => {
			if (envelope.scope !== 'work' || envelope.scopeId !== id) return
			if (envelope.event.type !== 'action.progress') return
			const payload = envelope.event.payload as {
				kind: string
				turns: number
				tokens: number
				startedAt: string
			}
			if (payload.kind !== 'rewrite') return
			setRewriteProgress({
				turns: payload.turns,
				tokens: payload.tokens,
				startedAt: payload.startedAt,
			})
		})
	}, [rewritingBusy, id])

	// 未处理的长动作结果（IPC-02）：离开页面或关闭对话框时未完成处置的
	// 重写提案与候选图集留在后端待处理库；回到这一章时重新挂上，
	// 横幅提供查看/丢弃。候选图集按作品列出，与章节无关。
	const [pendingRewrites, setPendingRewrites] = useState<
		Extract<PendingResult, { kind: 'rewrite' }>[]
	>([])
	const [pendingCandidates, setPendingCandidates] = useState<
		Extract<PendingResult, { kind: 'candidates' }>[]
	>([])
	// reloadPending 是会话内唯一的待处理库读取入口：章节切换、重写结果
	// 落地（关闭对话框/运行完成的 done 帧）、应用/丢弃消耗后都经它重取，
	// 横幅永远反映后端真实库存而不是渲染瞬间的一次性快照。
	const pendingGeneration = useRef(0)
	const reloadPending = useCallback(() => {
		const generation = ++pendingGeneration.current
		if (!chapterId) {
			setPendingRewrites([])
			setPendingCandidates([])
			return
		}
		const currentChapter = chapterId
		void window.novelive
			.call('editor.pendingResults', { workId: id, chapterId: currentChapter })
			.promise.then(
				({ results }) => {
					if (generation !== pendingGeneration.current) return
					setPendingRewrites(
						results.filter(
							(row): row is Extract<PendingResult, { kind: 'rewrite' }> =>
								row.kind === 'rewrite',
						),
					)
					setPendingCandidates(
						results.filter(
							(row): row is Extract<PendingResult, { kind: 'candidates' }> =>
								row.kind === 'candidates',
						),
					)
				},
				(failure) => {
					// 列表失败不等于「没有待处理」，但也不是致命错误：横幅保持现状。
					if (commandError.check(failure) && failure.code === 'cancelled')
						return
				},
			)
	}, [id, chapterId])

	useEffect(() => {
		setPendingRewrites([])
		setPendingCandidates([])
		reloadPending()
	}, [reloadPending])

	// 跨导航完成的运行（IPC-02）：重写/重绘在路上完成时后端落库 pending
	// 并发出 action.progress 的 done 帧——在这里把它变成横幅刷新。
	useEffect(() => {
		return window.novelive.on('event', (envelope) => {
			if (envelope.scope !== 'work' || envelope.scopeId !== id) return
			if (envelope.event.type !== 'action.progress') return
			const payload = envelope.event.payload as { kind: string; done?: boolean }
			if (
				(payload.kind === 'rewrite' || payload.kind === 'regenerate') &&
				payload.done
			)
				reloadPending()
		})
	}, [id, reloadPending])

	// 制作中守卫（ED-2）：打开的章节在重做/制作时转入只读提示。
	const productionLock = useEditorProductionLock({ workId: id, chapterId })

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
		paragraphParam,
		setSource,
		setFocusParagraphId,
	})

	const {
		accept,
		run,
		target,
		save: rawSave,
		discard: rawDiscard,
		undo: rawUndo,
		redo,
		changeExpression: rawChangeExpression,
		generateRewrite,
		applyRewrite,
		closeRewrite,
		resolveCompare,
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
		rewriteCall,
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
		setCompare,
		selfRevisionsRef,
		reloadPending,
	})

	// 稳定引用包装：句子行的 memo 依赖 save/discard/undo/changeExpression
	// 在打字期间引用不变。useEditorActions 每次渲染都返回新闭包（它必须
	// 闭包最新状态），稳定版经最新镜像 ref 转发——语义与直接调用一致，
	// 引用恒等。组合保存（fire-and-forget 的 `void run(save)`）同样在此
	// 固定：在页面/面板渲染里组合会每轮生成新闭包，行级 memo 全部失效。
	const saveRef = useRef(rawSave)
	saveRef.current = rawSave
	const save = useCallback(() => saveRef.current(), [])
	const discardRef = useRef(rawDiscard)
	discardRef.current = rawDiscard
	const discard = useCallback(() => discardRef.current(), [])
	const undoRef = useRef(rawUndo)
	undoRef.current = rawUndo
	const undo = useCallback(() => undoRef.current(), [])
	const changeExpressionRef = useRef(rawChangeExpression)
	changeExpressionRef.current = rawChangeExpression
	const changeExpression = useCallback(
		(next: string) => changeExpressionRef.current(next),
		[],
	)
	const runRef = useRef(run)
	runRef.current = run
	const saveAndRun = useCallback(() => {
		void runRef.current(() => saveRef.current())
	}, [])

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
		// 制作中锁定（ED-2）与写入在途同等对待：键盘是最后一条写路径，
		// Ctrl/⌘+S 与撤销/重做在制作期间都必须沉默。
		busy: busy || productionLock !== null,
		sentences,
		line,
		stopPreview,
		undo,
		redo,
		selectSentenceLine,
		save: saveAndRun,
	})

	// 纯草稿更新不依赖任何状态闭包：useCallback 固定引用，
	// 句子行的 memo 才能按行隔离重渲染。
	const updateSentence = useCallback(
		(
			lineNumber: number,
			patch: {
				text?: string
				displayAs?: string
				kind?: SentenceLine['kind']
				speaker?: string | null
			},
		) => {
			setDraft((current) => updateSentenceLine(current, lineNumber, patch))
		},
		[],
	)

	/**
	 * 结构编辑（ED-3）都先作用在草稿上：插入/删除/移动只改 draft 文本，
	 * 保存时由 line-diff 对齐成 insert/delete/move 批次一次落盘。
	 * 未保存前放弃修改即可整体还原——没有不可逆的破坏性操作。
	 */
	const insertSentence = useCallback(
		(lineNumber: number, position: 'above' | 'below') => {
			setDraft((current) => {
				const parts = current.split(/\r\n?|\n/)
				// 新行不带 id：保存时后端分配。缺省旁白行，创作者接着改文本。
				const at = position === 'above' ? lineNumber - 1 : lineNumber
				parts.splice(at, 0, ': ')
				return parts.join('\n')
			})
			// 让插入行成为当前行，方便立刻编辑。
			const targetLine = position === 'above' ? lineNumber : lineNumber + 1
			setLine(targetLine)
			setPosition((value) => ({ line: targetLine, key: value.key + 1 }))
		},
		[],
	)

	const deleteSentence = useCallback((lineNumber: number) => {
		setDraft((current) => {
			const parts = current.split(/(\r\n?|\n)/)
			const index = (lineNumber - 1) * 2
			if (parts[index] === undefined) return current
			// 连同一个相邻换行删掉，不留空行。
			if (parts[index + 1] !== undefined) parts.splice(index, 2)
			else if (parts[index - 1] !== undefined) parts.splice(index - 1, 2)
			else parts.splice(index, 1)
			return parts.join('')
		})
	}, [])

	const moveSentence = useCallback(
		(lineNumber: number, direction: 'up' | 'down') => {
			setDraft((current) => {
				const lines = current.split(/\r\n?|\n/)
				const index = lineNumber - 1
				const row = lines[index]
				if (row === undefined) return current
				// 跳过空行找到交换目标：上下相邻的 id 句子行。
				const step = direction === 'up' ? -1 : 1
				let targetIndex = index + step
				while (
					lines[targetIndex] !== undefined &&
					!(lines[targetIndex] as string).trim()
				)
					targetIndex += step
				if (lines[targetIndex] === undefined) return current
				lines[index] = lines[targetIndex] as string
				lines[targetIndex] = row
				return lines.join('\n')
			})
			const nextLine =
				direction === 'up' ? Math.max(1, lineNumber - 1) : lineNumber + 1
			setLine(nextLine)
			setPosition((value) => ({ line: nextLine, key: value.key + 1 }))
		},
		[],
	)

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
			next.delete('paragraph')
			return next
		})

	const rewriting = rewriteOpen || !!proposal

	// 查看待处理重写：提案装回对话框，沿用同一套用差异/勾选/应用路径。
	function viewPendingRewrite(
		row: Extract<PendingResult, { kind: 'rewrite' }>,
	) {
		setProposal(row.proposal)
		setSelected(row.proposal.hunks.map((hunk) => hunk.id))
		setInstruction(row.instruction)
		setRewriteSourceParagraph(undefined)
		setRewriteOpen(true)
	}

	function discardPendingRewrite(
		row: Extract<PendingResult, { kind: 'rewrite' }>,
	) {
		void (async () => {
			try {
				await window.novelive.call('editor.discardPending', {
					workId: id,
					pendingId: row.pendingId,
				}).promise
				setPendingRewrites((rows) =>
					rows.filter((item) => item.pendingId !== row.pendingId),
				)
			} catch (failure) {
				if (commandError.check(failure) && failure.code === 'cancelled') return
				setError(toPageError(failure))
			}
		})()
	}

	// 候选图集的查看在横幅点开一个挑选弹窗；这里只持有打开哪一组的状态，
	// 挑选本身走 editor.selectImage（选中即消耗整组，落选文件一并清理）。
	const [pendingPicker, setPendingPicker] = useState<Extract<
		PendingResult,
		{ kind: 'candidates' }
	> | null>(null)

	function discardPendingCandidates(
		row: Extract<PendingResult, { kind: 'candidates' }>,
	) {
		void (async () => {
			try {
				await window.novelive.call('editor.discardPending', {
					workId: id,
					pendingId: row.pendingId,
				}).promise
				setPendingCandidates((rows) =>
					rows.filter((item) => item.pendingId !== row.pendingId),
				)
			} catch (failure) {
				if (commandError.check(failure) && failure.code === 'cancelled') return
				setError(toPageError(failure))
			}
		})()
	}

	function resolvePendingCandidates(
		row: Extract<PendingResult, { kind: 'candidates' }>,
	) {
		setPendingCandidates((rows) =>
			rows.filter((item) => item.pendingId !== row.pendingId),
		)
		setPendingPicker(null)
	}

	return {
		id,
		workEyebrow,
		workChapters,
		chapterId,
		chapterIdParam,
		productionLock,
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
		rewriteCall,
		rewriteProgress,
		reloadPending,
		pendingRewrites,
		viewPendingRewrite,
		discardPendingRewrite,
		pendingCandidates,
		pendingPicker,
		setPendingPicker,
		resolvePendingCandidates,
		discardPendingCandidates,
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
		railDrawerOpen,
		setRailDrawerOpen,
		focusParagraphId,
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
		saveAndRun,
		discard,
		undo,
		redo,
		stopPreview,
		changeExpression,
		selectSentenceLine,
		updateSentence,
		insertSentence,
		deleteSentence,
		moveSentence,
		generateRewrite,
		applyRewrite,
		closeRewrite,
		resolveCompare,
		compare,
		setCompare,
		handleAskAgent,
		rewriting,
		toast,
	}
}
