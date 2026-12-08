import type { WorkSettings } from '@novelive/format/model'
import { MoreHorizontal } from 'lucide-react'
import { Dropdown } from '../../components/Dropdown'
import { CompactSelect } from '../../components/Form'
import { scoped } from '../../i18n'
import { type AssetLabelInfo, expressionLabel } from './display'
import { JumpPoints } from './JumpPoints'
import { ScriptEditor } from './ScriptEditor'
import { builtinMarks, markDisplayName } from './SentenceInspector'
import { SentenceList } from './SentenceList'
import type { SentenceLine } from './sentence-lines'

const t = scoped('editor')

type ExpressionInfo = { lineId: string; current: string; choices: string[] }

export interface ScriptPanelProps {
	advancedMode: boolean
	busy: boolean
	line: number
	sentenceCount: number
	markSuggestionsCount: number
	customMarks: WorkSettings['customMarks']
	expression: ExpressionInfo | undefined
	assetInfo: AssetLabelInfo
	draft: string
	position: { line: number; key: number }
	insert: { before: string; after: string; key: number } | undefined
	speakerNames: Record<string, string>
	sentences: SentenceLine[]
	savedNvs: string
	dirty: boolean
	pendingRefresh: boolean
	playing: boolean
	editedLineIds: ReadonlySet<string>
	onToggleAdvanced(): void
	onInsert(value: { before: string; after: string; key: number }): void
	onChangeExpression(next: string): void
	onJumpPosition(line: number): void
	onDraftChange(value: string): void
	onLine(line: number): void
	onUndo(): void
	onSelectLine(lineNumber: number): void
	onUpdateLine(
		lineNumber: number,
		patch: { text?: string; displayAs?: string },
	): void
	onInsertLine(lineNumber: number, position: 'above' | 'below'): void
	onDeleteLine(lineNumber: number): void
	onMoveLine(lineNumber: number, direction: 'up' | 'down'): void
	onSave(): void
	onDiscard(): void
	onAskAgent(sentence: SentenceLine): void
}

export function ScriptPanel({
	advancedMode,
	busy,
	line,
	sentenceCount,
	markSuggestionsCount,
	customMarks,
	expression,
	assetInfo,
	draft,
	position,
	insert,
	speakerNames,
	sentences,
	savedNvs,
	dirty,
	pendingRefresh,
	playing,
	editedLineIds,
	onToggleAdvanced,
	onInsert,
	onChangeExpression,
	onJumpPosition,
	onDraftChange,
	onLine,
	onUndo,
	onSelectLine,
	onUpdateLine,
	onInsertLine,
	onDeleteLine,
	onMoveLine,
	onSave,
	onDiscard,
	onAskAgent,
}: ScriptPanelProps) {
	return (
		<section className="editor-panel editor-script-panel">
			<header className="editor-panel-head">
				<div className="editor-view-segment" role="tablist">
					<button
						type="button"
						role="tab"
						aria-selected={!advancedMode}
						className="editor-view-item"
						data-active={!advancedMode || undefined}
						disabled={busy}
						onClick={() => {
							if (advancedMode) onToggleAdvanced()
						}}
					>
						{t('句子')}
						<span className="editor-view-count">{sentenceCount}</span>
					</button>
					<button
						type="button"
						role="tab"
						aria-selected={advancedMode}
						className="editor-view-item"
						data-active={advancedMode || undefined}
						disabled={busy}
						onClick={() => {
							if (!advancedMode) onToggleAdvanced()
						}}
					>
						{t('脚本')}
					</button>
				</div>
				{advancedMode && (
					<span className="editor-panel-note">
						{t('当前行 {{line}}', { line })}
					</span>
				)}
			</header>
			{advancedMode ? (
				<>
					<div
						className="editor-marks editor-script-toolbar"
						role="toolbar"
						aria-label={t('文本效果')}
					>
						{(
							[
								['em', '{em}', '{/em}'],
								['b', '{b}', '{/b}'],
								['ruby', t('{ruby 读音}'), '{/ruby}'],
								['wait', '{wait 0.5}', ''],
								['speed', '{speed 0.5}', '{/speed}'],
							] as const
						).map(([mark, before, after]) => (
							<button
								key={mark}
								type="button"
								className="editor-mark-btn"
								disabled={busy}
								onClick={() => onInsert({ before, after, key: Date.now() })}
							>
								{markDisplayName(mark)}
							</button>
						))}
						<Dropdown
							label={t('文本标记')}
							className="editor-script-moremarks nl-btn"
							trigger={
								<MoreHorizontal
									aria-hidden="true"
									size={14}
									strokeWidth={1.8}
								/>
							}
							items={[
								...builtinMarks.map((item) => item.id),
								...Object.keys(customMarks),
							].map((name) => ({
								label: markDisplayName(name),
								disabled: busy,
								onSelect: () =>
									onInsert({
										before: `{${name}}`,
										after: `{/${name}}`,
										key: Date.now(),
									}),
							}))}
						/>
						{expression && (
							<CompactSelect
								aria-label={t('表情')}
								value={expression.current}
								disabled={busy || dirty}
								onChange={onChangeExpression}
								options={expression.choices.map((choiceId) => ({
									value: choiceId,
									label: expressionLabel(choiceId, assetInfo),
								}))}
							/>
						)}
						<JumpPoints
							script={draft}
							disabled={busy}
							speakerNames={speakerNames}
							onJump={onJumpPosition}
						/>
					</div>
					<ScriptEditor
						readOnly={busy}
						autoFocus={!markSuggestionsCount}
						value={draft}
						onChange={onDraftChange}
						onLine={onLine}
						position={position}
						insert={insert}
						onUndo={onUndo}
					/>
				</>
			) : (
				<SentenceList
					sentences={sentences}
					savedNvs={savedNvs}
					activeLine={line}
					dirty={dirty}
					pendingRefresh={pendingRefresh}
					busy={busy}
					playing={playing}
					editedLineIds={editedLineIds}
					speakerNames={speakerNames}
					customMarks={customMarks}
					expression={expression}
					assetInfo={assetInfo}
					onSelectLine={onSelectLine}
					onUpdateLine={onUpdateLine}
					onInsertLine={onInsertLine}
					onDeleteLine={onDeleteLine}
					onMoveLine={onMoveLine}
					onChangeExpression={onChangeExpression}
					onSave={onSave}
					onDiscard={onDiscard}
					onUndo={onUndo}
					onAskAgent={onAskAgent}
				/>
			)}
		</section>
	)
}
