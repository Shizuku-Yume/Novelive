import type { CommandOutput } from '@novelive/creator/contract'
import { User } from 'lucide-react'
import { type RefObject, useCallback, useEffect, useRef, useState } from 'react'
import { Drawer } from '../../components/Extended'
import type { ToastFn } from '../../components/Toast'
import { scoped } from '../../i18n'
import { CastStrip } from './CastStrip'
import { type AssetLabelInfo, speakerDisplayName } from './display'
import { EditorStage } from './EditorStage'
import { LocalizedError } from './page-error'
import { ScriptPanel } from './ScriptPanel'
import { SentenceInspector } from './SentenceInspector'
import { SourcePanel } from './SourcePanel'
import {
	buildParagraphFirstLine,
	type StageSnapshot,
	sceneAssets,
} from './scene-assets'
import type { SentenceLine } from './sentence-lines'

const t = scoped('editor')

type Opening = CommandOutput<'editor.open'>
type Chapter = Opening['chapter']

const SPLIT_KEY = 'novelive.editor.sourceSplit'

function useContainerWidth(ref: RefObject<HTMLElement | null>) {
	const [width, setWidth] = useState(0)
	useEffect(() => {
		const el = ref.current
		if (!el) return
		const observer = new ResizeObserver((entries) => {
			const next = entries[0]?.contentRect.width
			if (next !== undefined) setWidth(next)
		})
		observer.observe(el)
		return () => observer.disconnect()
	}, [ref])
	return width
}

export interface EditorMainProps {
	workId: string
	opening: Opening
	chapter: Chapter
	scene: Chapter['scenes'][number]
	sceneIndex: number
	source: boolean
	snapshot: StageSnapshot
	sceneDisplay: string
	sentences: SentenceLine[]
	activeSentence: SentenceLine | undefined
	assetInfo: AssetLabelInfo
	stageRef: RefObject<HTMLDivElement | null>
	stageBoxRef: RefObject<HTMLElement | null>
	sourceViewportRef: RefObject<HTMLDivElement | null>
	playing: boolean
	paused: boolean
	regenerating: 'bg' | 'portrait' | null
	busy: boolean
	dirty: boolean
	line: number
	advancedMode: boolean
	pendingRefresh: boolean
	editedLineIds: ReadonlySet<string>
	draft: string
	position: { line: number; key: number }
	insert: { before: string; after: string; key: number } | undefined
	expression: { lineId: string; current: string; choices: string[] } | undefined
	run(action: () => Promise<void>): Promise<void>
	toast: ToastFn
	setOpening(
		value:
			| Opening
			| undefined
			| ((value: Opening | undefined) => Opening | undefined),
	): void
	setError(error: { text: string; detail?: string } | null): void
	setRegeneratingTarget(target: 'bg' | 'portrait' | null): void
	onTogglePause(): void
	onStopPlay(): void
	selectSentenceLine(lineNumber: number): void
	chooseScene(index: number, targetLine?: number): void
	onCloseSource(): void
	onAskParagraph(paragraph: { id: string; text: string }): void
	onToggleAdvanced(): void
	onInsert(value: { before: string; after: string; key: number }): void
	changeExpression(next: string): void
	onJumpPosition(line: number): void
	setDraft(value: string): void
	setLine(line: number): void
	undo(): void
	updateSentence(
		lineNumber: number,
		patch: {
			text?: string
			displayAs?: string
			kind?: SentenceLine['kind']
			speaker?: string | null
		},
	): void
	insertSentence(lineNumber: number, position: 'above' | 'below'): void
	deleteSentence(lineNumber: number): void
	moveSentence(lineNumber: number, direction: 'up' | 'down'): void
	onSave(): void
	discard(): void
	handleAskAgent(sentence: SentenceLine): void
	/** 页头「剧本」按钮：窄容器下剧本轨改走右侧抽屉。 */
	railDrawerOpen: boolean
	onRailDrawerChange(open: boolean): void
	/** 深链的段落 id：原文面板打开后滚动定位到它。 */
	focusParagraphId?: string | undefined
}

export function EditorMain(props: EditorMainProps) {
	const {
		workId,
		opening,
		chapter,
		scene,
		sceneIndex,
		source,
		snapshot,
		sceneDisplay,
		sentences,
		activeSentence,
		assetInfo,
		stageRef,
		stageBoxRef,
		sourceViewportRef,
		playing,
		paused,
		regenerating,
		busy,
		dirty,
		line,
		advancedMode,
		pendingRefresh,
		editedLineIds,
		draft,
		position,
		insert,
		expression,
		run,
		toast,
		setOpening,
		setError,
		setRegeneratingTarget,
		onTogglePause,
		onStopPlay,
		selectSentenceLine,
		chooseScene,
		onCloseSource,
		onAskParagraph,
		onToggleAdvanced,
		onInsert,
		changeExpression,
		onJumpPosition,
		setDraft,
		setLine,
		undo,
		updateSentence,
		insertSentence,
		deleteSentence,
		moveSentence,
		onSave,
		discard,
		handleAskAgent,
		railDrawerOpen,
		onRailDrawerChange,
		focusParagraphId,
	} = props

	const mainRef = useRef<HTMLDivElement>(null)
	const containerWidth = useContainerWidth(mainRef)
	const wide = containerWidth >= 1100
	const threeCol = containerWidth >= 1600 && source
	// 窄档（<1100px）：右轨整列收入抽屉，页头「剧本」按钮打开。
	const railInDrawer = !wide

	const sceneAssetList = sceneAssets(
		chapter.scenes.map((item) => item.nvs).join('\n\n'),
		{
			paragraphIds: chapter.paragraphs.map((p) => p.id),
			sceneIds: chapter.scenes.map((s) => s.sceneId),
			assets: opening.registry.entries,
			speakers: Object.keys(opening.speakerNames),
			customMarks: Object.keys(opening.settings.customMarks),
		},
		sceneIndex,
	)

	const applyAssetPath = useCallback(
		async (assetId: string) => {
			const asset = await window.novelive.call('production.resolveAsset', {
				workId,
				assetId,
			}).promise
			if (!asset) throw new LocalizedError(t('找不到素材'))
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
		},
		[workId, setOpening],
	)

	const activeIdx = activeSentence
		? sentences.findIndex((s) => s.lineNumber === activeSentence.lineNumber)
		: -1

	const scriptPanel = (
		<ScriptPanel
			advancedMode={advancedMode}
			busy={busy}
			line={line}
			sentenceCount={sentences.length}
			markSuggestionsCount={chapter.markSuggestions.length}
			customMarks={opening.settings.customMarks}
			expression={expression}
			assetInfo={assetInfo}
			draft={draft}
			position={position}
			insert={insert}
			speakerNames={opening.speakerNames}
			sentences={sentences}
			savedNvs={scene.nvs}
			dirty={dirty}
			pendingRefresh={pendingRefresh}
			playing={playing}
			editedLineIds={editedLineIds}
			onToggleAdvanced={onToggleAdvanced}
			onInsert={onInsert}
			onChangeExpression={changeExpression}
			onJumpPosition={onJumpPosition}
			onDraftChange={setDraft}
			onLine={setLine}
			onUndo={undo}
			onSelectLine={selectSentenceLine}
			onUpdateLine={updateSentence}
			onInsertLine={insertSentence}
			onDeleteLine={deleteSentence}
			onMoveLine={moveSentence}
			onSave={onSave}
			onDiscard={discard}
			onAskAgent={handleAskAgent}
		/>
	)

	// 当前句对应的原文段：左强调条只亮它；多段同起一句时视为无法区分、不亮。
	const paragraphFirstLine = buildParagraphFirstLine(scene.nvs, scene.sourceIds)
	const activeLineNumber = activeSentence?.lineNumber ?? 0
	const activeParagraphEntry = scene.sourceIds
		.map((id) => ({
			id,
			first: paragraphFirstLine[id] ?? Number.MAX_SAFE_INTEGER,
		}))
		.filter((entry) => entry.first <= activeLineNumber)
		.sort((a, b) => b.first - a.first)
	const activeParagraphId =
		activeParagraphEntry.length === 1 ||
		(activeParagraphEntry.length > 1 &&
			activeParagraphEntry[0]?.first !== activeParagraphEntry[1]?.first)
			? activeParagraphEntry[0]?.id
			: undefined

	const sourcePanel = (
		<SourcePanel
			paragraphs={chapter.paragraphs}
			activeSourceIds={scene.sourceIds}
			activeParagraphId={activeParagraphId}
			focusParagraphId={focusParagraphId}
			disabled={busy}
			viewportRef={sourceViewportRef}
			onClose={onCloseSource}
			onJumpParagraph={(paragraphId) => {
				const targetSceneIdx = chapter.scenes.findIndex((item) =>
					item.sourceIds.includes(paragraphId),
				)
				if (targetSceneIdx === undefined || targetSceneIdx < 0) return
				const targetScene = chapter.scenes[targetSceneIdx]
				const targetLine = targetScene
					? buildParagraphFirstLine(targetScene.nvs, targetScene.sourceIds)[
							paragraphId
						]
					: undefined
				if (targetSceneIdx !== sceneIndex) {
					if (dirty) {
						setError({ text: t('请先保存或放弃当前修改') })
						return
					}
					chooseScene(targetSceneIdx, targetLine)
				} else if (targetLine) {
					selectSentenceLine(targetLine)
				}
			}}
			onAskParagraph={onAskParagraph}
		/>
	)

	// 原文分屏比例（<1600px 且原文开）：右轨内上下分割，持久在 localStorage。
	const [splitRatio, setSplitRatio] = useState<number>(() => {
		const stored = Number(window.localStorage.getItem(SPLIT_KEY))
		return Number.isFinite(stored) && stored >= 0.2 && stored <= 0.8
			? stored
			: 0.5
	})
	const splitRef = useRef<HTMLDivElement>(null)
	const dragging = useRef(false)
	const onDividerDown = (event: React.PointerEvent<HTMLDivElement>) => {
		dragging.current = true
		event.currentTarget.setPointerCapture(event.pointerId)
	}
	const onDividerMove = (event: React.PointerEvent<HTMLDivElement>) => {
		if (!dragging.current) return
		const host = splitRef.current
		if (!host) return
		const bounds = host.getBoundingClientRect()
		const ratio = (event.clientY - bounds.top) / bounds.height
		const clamped = Math.min(0.8, Math.max(0.2, ratio))
		setSplitRatio(clamped)
		window.localStorage.setItem(SPLIT_KEY, String(clamped))
	}
	const onDividerUp = (event: React.PointerEvent<HTMLDivElement>) => {
		dragging.current = false
		event.currentTarget.releasePointerCapture(event.pointerId)
	}

	const inspector = (
		<SentenceInspector
			key={activeSentence?.lineId ?? activeSentence?.lineNumber ?? 'empty'}
			sentence={activeSentence}
			sentenceIndex={activeIdx}
			sentenceCount={sentences.length}
			speakerNames={opening.speakerNames}
			savedRaw={
				scene.nvs.split(/\r\n?|\n/)[(activeSentence?.lineNumber ?? 1) - 1] ?? ''
			}
			dirty={dirty}
			busy={busy}
			expression={expression}
			assetInfo={assetInfo}
			customMarks={opening.settings.customMarks}
			onUpdateLine={updateSentence}
			onInsertLine={insertSentence}
			onDeleteLine={deleteSentence}
			onMoveLine={moveSentence}
			onChangeExpression={changeExpression}
			onSave={onSave}
			onUndo={undo}
			onAskAgent={handleAskAgent}
		/>
	)

	const castStrip = (
		<CastStrip
			key={scene.sceneId}
			workId={workId}
			assets={sceneAssetList}
			registry={opening.registry.entries}
			speakerNames={opening.speakerNames}
			cast={snapshot.cast}
			activeBackgroundId={(snapshot.cg ?? snapshot.background)?.id}
			activeSpeakerId={
				activeSentence?.kind === 'dialogue' || activeSentence?.kind === 'inner'
					? activeSentence.speaker
					: undefined
			}
			assetInfo={assetInfo}
			disabled={busy || dirty}
			run={run}
			onApplied={applyAssetPath}
			onRegeneratingChange={setRegeneratingTarget}
			onExpressionChange={changeExpression}
		/>
	)

	return (
		<div
			className="editor-main"
			data-source={source || undefined}
			data-three-col={threeCol || undefined}
			data-rail-drawer={railInDrawer || undefined}
			ref={mainRef}
		>
			<div className="editor-stage-column">
				<EditorStage
					stageRef={stageRef}
					stageBoxRef={stageBoxRef}
					snapshot={{ ...snapshot, sceneTitle: sceneDisplay }}
					sentences={sentences}
					activeSentence={activeSentence}
					speakerNames={opening.speakerNames}
					assetInfo={assetInfo}
					customMarks={opening.settings.customMarks}
					playing={playing}
					paused={paused}
					regenerating={regenerating}
					onSelectLine={selectSentenceLine}
					onTogglePause={onTogglePause}
					onStopPlay={onStopPlay}
					onCastClick={(charId) => {
						const found = sentences.find((s) => s.speaker === charId)
						if (found) selectSentenceLine(found.lineNumber)
						else
							toast(
								t('{{name}}在这一场没有台词', {
									name: speakerDisplayName(opening.speakerNames, charId),
								}),
								User,
							)
					}}
				/>
				{castStrip}
				{inspector}
			</div>

			{/* 右轨：句子/脚本列；<1600px 且原文开时上下 50/50 分屏，≥1600px 原文独立第三栏。 */}
			{!railInDrawer && (
				<div className="editor-rail">
					{source && !threeCol ? (
						<div
							className="editor-rail-split"
							ref={splitRef}
							style={{
								gridTemplateRows: `minmax(180px, ${splitRatio * 100}%) 6px minmax(180px, 1fr)`,
							}}
						>
							<div className="editor-rail-pane">{scriptPanel}</div>
							<hr
								className="editor-rail-divider"
								tabIndex={0}
								aria-orientation="horizontal"
								aria-label={t('调整原文分屏')}
								aria-valuenow={Math.round(splitRatio * 100)}
								onPointerDown={onDividerDown}
								onPointerMove={onDividerMove}
								onPointerUp={onDividerUp}
								onKeyDown={(event) => {
									const delta =
										event.key === 'ArrowUp'
											? -0.05
											: event.key === 'ArrowDown'
												? 0.05
												: 0
									if (!delta) return
									event.preventDefault()
									const next = Math.min(0.8, Math.max(0.2, splitRatio + delta))
									setSplitRatio(next)
									window.localStorage.setItem(SPLIT_KEY, String(next))
								}}
							/>
							<div className="editor-rail-pane editor-source-pane">
								{sourcePanel}
							</div>
						</div>
					) : (
						<div className="editor-rail-pane">{scriptPanel}</div>
					)}
				</div>
			)}
			{threeCol && (
				<div className="editor-rail editor-rail-pane editor-source-column">
					{sourcePanel}
				</div>
			)}

			{/* <1100px：剧本轨整体进抽屉，页头「剧本」开关。 */}
			<Drawer
				open={railInDrawer && railDrawerOpen}
				title={t('剧本')}
				onClose={() => onRailDrawerChange(false)}
				width={420}
			>
				{scriptPanel}
			</Drawer>
		</div>
	)
}
