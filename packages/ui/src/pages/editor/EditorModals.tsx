import {
	type CommandOutput,
	commandError,
	type RewriteProposal,
} from '@novelive/creator/contract'
import type { RefObject } from 'react'
import { formatParagraphLabel } from '../../format/chapter'
import { scoped } from '../../i18n'
import type { AssetLabelInfo } from './display'
import { EditorPanels } from './EditorPanels'
import { RewriteModal, SourceRewriteModal } from './RewriteModal'

const t = scoped('editor')

type Opening = CommandOutput<'editor.open'>
type Chapter = Opening['chapter']

type EditTarget = {
	workId: string
	chapterId: string
	editorId: string
	expectedRevision: string
}

export interface EditorModalsProps {
	workId: string
	opening: Opening
	chapter: Chapter
	scene: Chapter['scenes'][number] | undefined
	sceneIndex: number
	chapterId: string
	currentChapterIndex: number
	target: EditTarget | undefined
	busy: boolean
	dirty: boolean
	rewriting: boolean
	error: { text: string; detail?: string } | null
	assetInfo: AssetLabelInfo
	undoLinesCount: number
	historyOpen: boolean
	rulesOpen: boolean
	instruction: string
	proposal: RewriteProposal | undefined
	selected: string[]
	rewriteSourceParagraph: { id: string; text: string } | undefined
	sourceAskParagraph: { id: string; text: string } | null
	sourceAskInstruction: string
	rewriteRequest: RefObject<number>
	rewriteCall: RefObject<{ cancel(): void } | null>
	rewriteProgress: { turns: number; tokens: number; startedAt: string } | null
	run(action: () => Promise<void>): Promise<void>
	undo(): void
	setOpening(
		value:
			| Opening
			| undefined
			| ((value: Opening | undefined) => Opening | undefined),
	): void
	setError(error: { text: string; detail?: string } | null): void
	setHistoryOpen(open: boolean): void
	setRulesOpen(open: boolean): void
	setInstruction(value: string): void
	setSelected(value: string[] | ((value: string[]) => string[])): void
	setProposal(value: RewriteProposal | undefined): void
	setRewriteOpen(open: boolean): void
	setRewriteSourceParagraph(
		value: { id: string; text: string } | undefined,
	): void
	setSourceAskParagraph(value: { id: string; text: string } | null): void
	setSourceAskInstruction(value: string): void
	chooseScene(index: number, targetLine?: number): void
	generateRewrite(): void
	applyRewrite(): void
	closeRewrite(): void
}

export function EditorModals({
	workId,
	opening,
	chapter,
	scene,
	sceneIndex,
	chapterId,
	currentChapterIndex,
	target,
	busy,
	dirty,
	rewriting,
	error,
	assetInfo,
	undoLinesCount,
	historyOpen,
	rulesOpen,
	instruction,
	proposal,
	selected,
	rewriteSourceParagraph,
	sourceAskParagraph,
	sourceAskInstruction,
	rewriteRequest,
	rewriteCall,
	rewriteProgress,
	run,
	undo,
	setOpening,
	setError,
	setHistoryOpen,
	setRulesOpen,
	setInstruction,
	setSelected,
	setProposal,
	setRewriteOpen,
	setRewriteSourceParagraph,
	setSourceAskParagraph,
	setSourceAskInstruction,
	chooseScene,
	generateRewrite,
	applyRewrite,
	closeRewrite,
}: EditorModalsProps) {
	return (
		<>
			{scene && (
				<EditorPanels
					workId={workId}
					chapterId={chapterId}
					chapterIndex={currentChapterIndex}
					rulesRevision={opening.settingsRevision}
					workRules={opening.settings.rules}
					chapterRules={opening.settings.chapterRules[chapterId] ?? []}
					disabled={busy}
					revision={chapter.revision}
					customMarks={opening.settings.customMarks}
					speakerNames={opening.speakerNames}
					assetInfo={assetInfo}
					historyOpen={historyOpen}
					rulesOpen={rulesOpen}
					canUndo={undoLinesCount > 0 && !dirty}
					onCloseHistory={() => setHistoryOpen(false)}
					onCloseRules={() => setRulesOpen(false)}
					onUndo={undo}
					run={run}
					onSavedRules={(targetScope, nextRevision, rules) =>
						setOpening((value) =>
							value
								? {
										...value,
										settingsRevision: nextRevision,
										settings: {
											...value.settings,
											...(targetScope === 'work'
												? { rules }
												: {
														chapterRules: {
															...value.settings.chapterRules,
															[chapterId]: rules,
														},
													}),
										},
									}
								: value,
						)
					}
				/>
			)}
			{scene && (
				<RewriteModal
					open={rewriting}
					instruction={instruction}
					sourceParagraph={rewriteSourceParagraph}
					proposal={proposal}
					selected={selected}
					loading={busy && rewriting && !proposal}
					error={rewriting ? (error ?? undefined) : undefined}
					dirty={dirty}
					busy={busy}
					speakerNames={opening.speakerNames}
					customMarks={opening.settings.customMarks}
					sceneNvs={scene.nvs}
					assetInfo={assetInfo}
					onInstructionChange={setInstruction}
					onToggleHunk={(hunkId, checked) =>
						setSelected((value) =>
							checked ? [...value, hunkId] : value.filter((v) => v !== hunkId),
						)
					}
					onGenerate={generateRewrite}
					onApply={applyRewrite}
					onClose={closeRewrite}
					progress={rewriteProgress}
					onStop={() => {
						rewriteCall.current?.cancel()
						rewriteCall.current = null
					}}
				/>
			)}
			<SourceRewriteModal
				paragraph={sourceAskParagraph}
				instruction={sourceAskInstruction}
				busy={busy}
				onInstructionChange={setSourceAskInstruction}
				onClose={() => setSourceAskParagraph(null)}
				onConfirm={() => {
					if (!sourceAskParagraph) return
					const paragraph = sourceAskParagraph
					setSourceAskParagraph(null)
					// Jump to the scene containing this paragraph
					const foundIdx = chapter.scenes.findIndex((item) =>
						item.sourceIds.includes(paragraph.id),
					)
					const resolvedIdx =
						foundIdx !== undefined && foundIdx >= 0 ? foundIdx : sceneIndex
					const targetScene = chapter.scenes[resolvedIdx]
					if (resolvedIdx !== sceneIndex) {
						if (dirty) {
							setError({ text: t('请先保存或放弃当前修改') })
							return
						}
						chooseScene(resolvedIdx)
					}
					setRewriteSourceParagraph(paragraph)
					const paragraphLabel = formatParagraphLabel(paragraph.id)
					const instructionText =
						sourceAskInstruction.trim() ||
						(paragraphLabel
							? t('按原文{{paragraph}}调整这一场', {
									paragraph: paragraphLabel,
								})
							: t('按这段原文调整这一场'))
					setInstruction(instructionText)
					setRewriteOpen(true)
					// Kick off rewrite immediately
					if (!target || !targetScene) return
					void run(async () => {
						const request = ++rewriteRequest.current
						const call = window.novelive.call('editor.rewriteScene', {
							workId,
							chapterId: target.chapterId,
							sceneId: targetScene.sceneId,
							expectedRevision: target.expectedRevision,
							instruction: instructionText,
							sourceIds: [paragraph.id],
						})
						rewriteCall.current = call
						try {
							const value = await call.promise
							if (request !== rewriteRequest.current) return
							setProposal(value)
							setSelected(value.hunks.map((hunk) => hunk.id))
						} catch (failure) {
							if (commandError.check(failure) && failure.code === 'cancelled')
								return
							throw failure
						} finally {
							if (rewriteCall.current === call) rewriteCall.current = null
						}
					})
				}}
			/>
		</>
	)
}
