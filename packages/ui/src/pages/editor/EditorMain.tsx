import type { CommandOutput } from '@novelive/creator/contract'
import { User } from 'lucide-react'
import type { RefObject } from 'react'
import type { ToastFn } from '../../components/Toast'
import { scoped } from '../../i18n'
import { type AssetLabelInfo, speakerDisplayName } from './display'
import { EditorStage } from './EditorStage'
import { LocalizedError } from './page-error'
import { SceneImages } from './SceneImages'
import { ScriptPanel } from './ScriptPanel'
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
	activePortraitId: string | undefined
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
	// ScriptPanel wiring
	onToggleAdvanced(): void
	onInsert(value: { before: string; after: string; key: number }): void
	changeExpression(next: string): void
	onJumpPosition(line: number): void
	setDraft(value: string): void
	setLine(line: number): void
	undo(): void
	updateSentence(
		lineNumber: number,
		patch: { text?: string; displayAs?: string },
	): void
	insertSentence(lineNumber: number, position: 'above' | 'below'): void
	deleteSentence(lineNumber: number): void
	moveSentence(lineNumber: number, direction: 'up' | 'down'): void
	onSave(): void
	discard(): void
	handleAskAgent(sentence: SentenceLine): void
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
		activePortraitId,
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
	} = props

	return (
		<div className="editor-main" data-source={source || undefined}>
			<div className="editor-stage-column">
				<div className="editor-stage-frame">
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
					<SceneImages
						key={scene.sceneId}
						workId={workId}
						assets={sceneAssets(
							chapter.scenes.map((item) => item.nvs).join('\n\n'),
							{
								paragraphIds: chapter.paragraphs.map((p) => p.id),
								sceneIds: chapter.scenes.map((s) => s.sceneId),
								assets: opening.registry.entries,
								speakers: Object.keys(opening.speakerNames),
								customMarks: Object.keys(opening.settings.customMarks),
							},
							sceneIndex,
						)}
						activeBackgroundId={(snapshot.cg ?? snapshot.background)?.id}
						activePortraitId={activePortraitId}
						assetInfo={assetInfo}
						disabled={busy || dirty}
						run={run}
						onRegeneratingChange={setRegeneratingTarget}
						onApplied={async (assetId) => {
							const asset = await window.novelive.call(
								'production.resolveAsset',
								{ workId, assetId },
							).promise
							if (!asset) throw new LocalizedError(t('找不到素材'))
							setOpening((value) =>
								value
									? {
											...value,
											registry: {
												...value.registry,
												entries: value.registry.entries.map((entry) =>
													entry.id === assetId
														? {
																...entry,
																path: asset.cachePath,
															}
														: entry,
												),
											},
										}
									: value,
							)
						}}
					/>
				</div>
			</div>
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
			{source && (
				<section className="editor-panel editor-source-panel">
					<SourcePanel
						paragraphs={chapter.paragraphs}
						activeSourceIds={scene.sourceIds}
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
								? buildParagraphFirstLine(
										targetScene.nvs,
										targetScene.sourceIds,
									)[paragraphId]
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
				</section>
			)}
		</div>
	)
}
