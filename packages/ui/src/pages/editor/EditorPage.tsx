import { ArrowLeft, BookOpen, FileText } from 'lucide-react'
import {
	ButtonLink,
	ErrorNotice,
	LoadingState,
} from '../../components/Feedback'
import { EmptyState, Page } from '../../components/Page'
import { scoped } from '../../i18n'
import { workRoute } from '../../routes/production'
import { EditorMain } from './EditorMain'
import { EditorModals } from './EditorModals'
import { EditorSubtitle } from './EditorSubtitle'
import { EditorToolbar } from './EditorToolbar'
import { MarkBannerList } from './MarkBannerList'
import { useEditorPage } from './useEditorPage'
import '../player/player.css'
import './editor.css'

const t = scoped('editor')

export function EditorPage() {
	const editor = useEditorPage()
	const {
		id,
		workEyebrow,
		workChapters,
		chapterId,
		chapterIdParam,
		opening,
		chapter,
		scene,
		error,
		busy,
		dirty,
		rewriting,
	} = editor

	const alert = error ? (
		<ErrorNotice
			className="editor-error"
			message={error.text}
			detail={error.detail}
		/>
	) : null

	return (
		<Page
			title={t('编辑器')}
			width="full"
			eyebrow={workEyebrow}
			subtitle={
				scene &&
				chapter && (
					<EditorSubtitle
						chapter={chapter}
						chapterId={chapterId}
						chapters={editor.chapters}
						sceneIndex={editor.sceneIndex}
						busy={busy}
						dirty={dirty}
						onChooseChapter={editor.chooseChapter}
						onChooseScene={editor.chooseScene}
					/>
				)
			}
			actions={
				<EditorToolbar
					hasScene={!!scene}
					source={editor.source}
					preview={editor.preview > 0}
					undoLinesCount={editor.undoLines.length}
					redoStackCount={editor.redoStack.length}
					dirty={dirty}
					pendingRefresh={editor.pendingRefresh}
					busy={busy}
					onToggleSource={() => editor.setSource((v) => !v)}
					onStartPreview={() => {
						editor.previewStartLineRef.current = editor.line
						editor.liveBeatLineRef.current = editor.line
						editor.setPaused(false)
						editor.setPreview((v) => v + 1)
					}}
					onUndo={editor.undo}
					onRedo={editor.redo}
					onOpenHistory={() => editor.setHistoryOpen(true)}
					onOpenRules={() => editor.setRulesOpen(true)}
					onOpenRewrite={() => {
						editor.setRewriteSourceParagraph(undefined)
						editor.setRewriteOpen(true)
					}}
					onDiscard={editor.discard}
					onSave={() => void editor.run(editor.save)}
				/>
			}
		>
			<div className="editor-workbench" aria-busy={busy}>
				{error && !rewriting && alert}
				{!opening &&
					!error &&
					(workChapters !== undefined &&
					workChapters.length === 0 &&
					chapterIdParam === null ? (
						<EmptyState
							icon={BookOpen}
							text={t('这部作品还没有章节')}
							actions={
								<ButtonLink
									variant="primary"
									icon={ArrowLeft}
									to={workRoute('work', id)}
								>
									{t('返回作品页')}
								</ButtonLink>
							}
						/>
					) : (
						<LoadingState text={t('正在打开编辑器')} />
					))}
				{opening && (
					<>
						{chapter && (
							<MarkBannerList
								chapter={chapter}
								target={editor.target}
								workId={id}
								editorId={opening.editorId}
								disabled={busy || dirty}
								run={editor.run}
								accept={editor.accept}
								setOpening={editor.setOpening}
							/>
						)}
						{!scene ? (
							<EmptyState icon={FileText} text={t('本章还没有剧本')} />
						) : (
							chapter && (
								<EditorMain
									workId={id}
									opening={opening}
									chapter={chapter}
									scene={scene}
									sceneIndex={editor.sceneIndex}
									source={editor.source}
									snapshot={editor.snapshot}
									sceneDisplay={editor.sceneDisplay}
									sentences={editor.sentences}
									activeSentence={editor.activeSentence}
									assetInfo={editor.assetInfo}
									stageRef={editor.stage}
									stageBoxRef={editor.stageBox}
									sourceViewportRef={editor.sourceViewport}
									playing={editor.preview > 0}
									paused={editor.paused}
									regenerating={editor.regeneratingTarget}
									busy={busy}
									dirty={dirty}
									line={editor.line}
									activePortraitId={editor.activePortraitId}
									advancedMode={editor.advancedMode}
									pendingRefresh={editor.pendingRefresh}
									editedLineIds={editor.editedLineIds}
									draft={editor.draft}
									position={editor.position}
									insert={editor.insert}
									expression={editor.expression}
									run={editor.run}
									toast={editor.toast}
									setOpening={editor.setOpening}
									setError={editor.setError}
									setRegeneratingTarget={editor.setRegeneratingTarget}
									onTogglePause={() => {
										if (!editor.paused) {
											// Pausing: sync the live beat line and freeze
											const atLine = editor.liveBeatLineRef.current
											editor.setLine(atLine)
											editor.setPosition((p) => ({
												line: atLine,
												key: p.key + 1,
											}))
											editor.setPaused(true)
										} else {
											// Resuming: use current line (may have been edited)
											editor.previewStartLineRef.current = editor.line
											editor.setPaused(false)
										}
									}}
									onStopPlay={editor.stopPreview}
									selectSentenceLine={editor.selectSentenceLine}
									chooseScene={editor.chooseScene}
									onCloseSource={() => editor.setSource(false)}
									onAskParagraph={(paragraph) => {
										editor.setSourceAskParagraph(paragraph)
										editor.setSourceAskInstruction('')
									}}
									onToggleAdvanced={() =>
										editor.setAdvancedMode((value) => !value)
									}
									onInsert={editor.setInsert}
									changeExpression={editor.changeExpression}
									onJumpPosition={(jumpLine) =>
										editor.setPosition((value) => ({
											line: jumpLine,
											key: value.key + 1,
										}))
									}
									setDraft={editor.setDraft}
									setLine={editor.setLine}
									undo={editor.undo}
									updateSentence={editor.updateSentence}
									onSave={() => void editor.run(editor.save)}
									discard={editor.discard}
									handleAskAgent={editor.handleAskAgent}
								/>
							)
						)}
						{scene && chapterId && chapter && (
							<EditorModals
								workId={id}
								opening={opening}
								chapter={chapter}
								scene={scene}
								sceneIndex={editor.sceneIndex}
								chapterId={chapterId}
								currentChapterIndex={editor.currentChapterIndex}
								target={editor.target}
								busy={busy}
								dirty={dirty}
								rewriting={rewriting}
								error={error}
								assetInfo={editor.assetInfo}
								undoLinesCount={editor.undoLines.length}
								historyOpen={editor.historyOpen}
								rulesOpen={editor.rulesOpen}
								instruction={editor.instruction}
								proposal={editor.proposal}
								selected={editor.selected}
								rewriteSourceParagraph={editor.rewriteSourceParagraph}
								sourceAskParagraph={editor.sourceAskParagraph}
								sourceAskInstruction={editor.sourceAskInstruction}
								rewriteRequest={editor.rewriteRequest}
								run={editor.run}
								undo={editor.undo}
								setOpening={editor.setOpening}
								setError={editor.setError}
								setHistoryOpen={editor.setHistoryOpen}
								setRulesOpen={editor.setRulesOpen}
								setInstruction={editor.setInstruction}
								setSelected={editor.setSelected}
								setProposal={editor.setProposal}
								setRewriteOpen={editor.setRewriteOpen}
								setRewriteSourceParagraph={editor.setRewriteSourceParagraph}
								setSourceAskParagraph={editor.setSourceAskParagraph}
								setSourceAskInstruction={editor.setSourceAskInstruction}
								chooseScene={editor.chooseScene}
								generateRewrite={editor.generateRewrite}
								applyRewrite={editor.applyRewrite}
								closeRewrite={editor.closeRewrite}
							/>
						)}
					</>
				)}
			</div>
		</Page>
	)
}
