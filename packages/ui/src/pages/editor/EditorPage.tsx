import { ArrowLeft, BookOpen, FileText, Hammer } from 'lucide-react'
import { Banner } from '../../components/Extended'
import {
	ButtonLink,
	ErrorNotice,
	LoadingState,
} from '../../components/Feedback'
import { Modal } from '../../components/Modal'
import { EmptyState, Page, PageAction } from '../../components/Page'
import { scoped } from '../../i18n'
import { workRoute } from '../../routes/production'
import { CompareModal } from './CompareModal'
import { EditorMain } from './EditorMain'
import { EditorModals } from './EditorModals'
import { EditorSubtitle } from './EditorSubtitle'
import { EditorToolbar } from './EditorToolbar'
import { PendingTray } from './PendingTray'
import { useEditorPage } from './useEditorPage'
import '../player/player.css'
import './editor.css'

const t = scoped('editor')

export function EditorPage() {
	const editor = useEditorPage()
	const {
		id,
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

	// 制作中只读守卫（ED-2）：锁定期间一切写入入口按 busy 处理——
	// 保存/撤销/重做/重写/标记确认全部不可用，预览与浏览不受影响。
	const locked = editor.productionLock !== null
	const editBusy = busy || locked

	const alert = error ? (
		<ErrorNotice
			className="editor-error"
			message={error.text}
			detail={error.detail}
		/>
	) : null

	return (
		<Page
			title={
				<>
					<span className="editor-sr-only">{t('编辑器')}</span>
					{scene && chapter ? (
						<EditorSubtitle
							chapter={chapter}
							chapterId={chapterId}
							chapters={editor.chapters}
							sceneIndex={editor.sceneIndex}
							busy={editBusy}
							dirty={dirty}
							onChooseChapter={editor.chooseChapter}
							onChooseScene={editor.chooseScene}
						/>
					) : (
						<span className="editor-header-placeholder">{t('编辑器')}</span>
					)}
				</>
			}
			width="full"
			compactHeader
			actions={
				<>
					{chapter && opening && (
						<PendingTray
							marks={chapter.markSuggestions}
							pendingRewrites={editor.pendingRewrites}
							pendingCandidates={editor.pendingCandidates}
							disabled={editBusy || dirty}
							onAcceptMark={(mark) =>
								void editor.run(async () => {
									if (!editor.target) return
									const resolved = await window.novelive.call(
										'editor.resolveMark',
										{
											...editor.target,
											suggestionId: mark.id,
											decision: 'accept',
										},
									).promise
									const fresh = await window.novelive.call('editor.snapshot', {
										workId: id,
										chapterId: editor.target.chapterId,
										editorId: opening.editorId,
									}).promise
									editor.setOpening((value) =>
										value
											? {
													...value,
													settings: fresh.settings,
													settingsRevision: fresh.settingsRevision,
												}
											: value,
									)
									editor.accept(resolved)
								})
							}
							onRejectMark={(mark) =>
								void editor.run(async () => {
									if (!editor.target) return
									const resolved = await window.novelive.call(
										'editor.resolveMark',
										{
											...editor.target,
											suggestionId: mark.id,
											decision: 'reject',
										},
									).promise
									editor.accept(resolved)
								})
							}
							onViewRewrite={editor.viewPendingRewrite}
							onDiscardRewrite={editor.discardPendingRewrite}
							onViewCandidates={editor.setPendingPicker}
							onDiscardCandidates={editor.discardPendingCandidates}
						/>
					)}
					<EditorToolbar
						hasScene={!!scene}
						source={editor.source}
						preview={editor.preview > 0}
						paused={editor.paused}
						undoLinesCount={editor.undoLines.length}
						redoStackCount={editor.redoStack.length}
						dirty={dirty}
						pendingRefresh={editor.pendingRefresh}
						busy={editBusy}
						onToggleSource={() => editor.setSource((v) => !v)}
						onStartPreview={() => {
							editor.previewStartLineRef.current = editor.line
							editor.liveBeatLineRef.current = editor.line
							editor.setPaused(false)
							editor.setPreview((v) => v + 1)
						}}
						onTogglePause={() => {
							if (!editor.paused) {
								const atLine = editor.liveBeatLineRef.current
								editor.setLine(atLine)
								editor.setPosition((p) => ({
									line: atLine,
									key: p.key + 1,
								}))
								editor.setPaused(true)
							} else {
								editor.previewStartLineRef.current = editor.line
								editor.setPaused(false)
							}
						}}
						onStopPreview={editor.stopPreview}
						onUndo={editor.undo}
						onRedo={editor.redo}
						onOpenHistory={() => editor.setHistoryOpen(true)}
						onOpenRules={() => editor.setRulesOpen(true)}
						onOpenRewrite={() => {
							editor.setRewriteSourceParagraph(undefined)
							editor.setRewriteOpen(true)
						}}
						onDiscard={editor.discard}
						onSave={editor.saveAndRun}
						onOpenRailDrawer={() => editor.setRailDrawerOpen(true)}
					/>
				</>
			}
		>
			<div className="editor-workbench" aria-busy={busy}>
				{error && !rewriting && error.code !== 'unpublished' && alert}
				{error?.code === 'unpublished' && !opening ? (
					<EmptyState
						icon={Hammer}
						text={t('本章尚未制作完成')}
						title={t('还没有可以编辑的内容')}
						actions={
							<PageAction icon={Hammer} to={`/work/${id}/production`}>
								{t('前往制作状态页')}
							</PageAction>
						}
					/>
				) : null}
				{editor.productionLock && opening ? (
					<Banner kind="warning" className="editor-production-lock">
						{editor.productionLock.reason}
					</Banner>
				) : null}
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
						{!scene ? (
							<EmptyState
								icon={FileText}
								title={t('本章还没有剧本')}
								text={t('剧本在制作面板里生成后再回到这里编辑。')}
								actions={
									<PageAction icon={Hammer} to={`/work/${id}/production`}>
										{t('前往制作面板')}
									</PageAction>
								}
							/>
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
									busy={editBusy}
									dirty={dirty}
									line={editor.line}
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
									insertSentence={editor.insertSentence}
									deleteSentence={editor.deleteSentence}
									moveSentence={editor.moveSentence}
									onSave={editor.saveAndRun}
									discard={editor.discard}
									handleAskAgent={editor.handleAskAgent}
									railDrawerOpen={editor.railDrawerOpen}
									onRailDrawerChange={editor.setRailDrawerOpen}
									focusParagraphId={editor.focusParagraphId}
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
								busy={editBusy}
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
								rewriteCall={editor.rewriteCall}
								rewriteProgress={editor.rewriteProgress}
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
						{opening.settings && (
							<CompareModal
								compare={editor.compare}
								customMarks={opening.settings.customMarks}
								onClose={() => editor.setCompare(undefined)}
								onResolve={(choice) =>
									editor.compare &&
									editor.resolveCompare(editor.compare, choice)
								}
							/>
						)}
						{editor.pendingPicker && (
							<Modal
								open
								title={t('挑选新的版本')}
								onClose={() => editor.setPendingPicker(null)}
								width={560}
							>
								<p className="regenerate-picker-note">
									{t('不挑选也没关系：候选会保留，之后还能回来处理。')}
								</p>
								<section
									className="editor-candidates-grid"
									aria-label={t('候选图片')}
								>
									{editor.pendingPicker.candidates.map((candidate, index) => (
										<button
											type="button"
											className="editor-candidate-card"
											key={candidate.id}
											aria-label={t('选择版本 {{value}}', {
												value: index + 1,
											})}
											onClick={() =>
												void editor.run(async () => {
													const row = editor.pendingPicker
													if (!row) return
													const { revision } = await window.novelive.call(
														'editor.imageRevision',
														{ workId: id, assetId: row.assetId },
													).promise
													await window.novelive.call('editor.selectImage', {
														workId: id,
														assetId: row.assetId,
														expectedRevision: revision,
														candidateId: candidate.id,
													}).promise
													editor.resolvePendingCandidates(row)
													// 与新鲜流程同一套舞台刷新（EditorMain onApplied）：
													// 装回的素材路径进 registry，舞台立即换图，
													// 不能等整章重载。
													const asset = await window.novelive.call(
														'production.resolveAsset',
														{ workId: id, assetId: row.assetId },
													).promise
													if (asset)
														editor.setOpening((value) =>
															value
																? {
																		...value,
																		registry: {
																			...value.registry,
																			entries: value.registry.entries.map(
																				(entry) =>
																					entry.id === row.assetId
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
												})
											}
										>
											<img
												src={window.novelive.resourceUrl(candidate.cachePath)}
												alt={t('候选版本 {{value}}', { value: index + 1 })}
												decoding="async"
											/>
											<span className="editor-candidate-badge label-caps label-caps-zh">
												{t('候选 {{value}}', { value: index + 1 })}
											</span>
										</button>
									))}
								</section>
							</Modal>
						)}
					</>
				)}
			</div>
		</Page>
	)
}
