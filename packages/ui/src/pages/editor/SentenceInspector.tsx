import type { WorkSettings } from '@novelive/format/model'
import {
	AlignLeft,
	ArrowDown,
	ArrowUp,
	Check,
	ChevronDown,
	Clock3,
	Gauge,
	Languages,
	type LucideIcon,
	MessageSquare,
	MoreHorizontal,
	Plus,
	Sparkles,
	Subtitles,
	Trash2,
} from 'lucide-react'
import { useRef, useState } from 'react'
import { Button, IconButton } from '../../components/Button'
import { Chip } from '../../components/Card'
import { Collapse } from '../../components/Collapse'
import { Dropdown } from '../../components/Dropdown'
import { Tooltip } from '../../components/Extended'
import { CompactSelect, TextInput } from '../../components/Form'
import { OverlayScrollbar } from '../../components/ScrollArea'
import { humanizeSlug } from '../../format/asset'
import { msg, scoped } from '../../i18n'
import { type AssetLabelInfo, expressionLabel } from './display'
import {
	type MarkSpan,
	removeMarkSpan,
	rewriteMarkSpan,
	type SentenceKind,
	type SentenceLine,
	scanMarks,
} from './sentence-lines'

const t = scoped('editor')

export const kindMeta: Record<
	SentenceKind,
	{ label: string; icon: LucideIcon }
> = {
	dialogue: { label: msg('对白'), icon: MessageSquare },
	inner: { label: msg('内心独白'), icon: Sparkles },
	narration: { label: msg('旁白'), icon: AlignLeft },
	caption: { label: msg('字幕'), icon: Subtitles },
}

export const builtinMarks = [
	{ id: 'em', label: msg('强调') },
	{ id: 'b', label: msg('加粗') },
	{ id: 'dim', label: msg('弱化') },
	{ id: 'whisper', label: msg('小声') },
	{ id: 'shout', label: msg('大喊') },
	{ id: 'glitch', label: msg('扭曲') },
	{ id: 'hl', label: msg('高亮') },
] as const

export function markDisplayName(id: string): string {
	const found = builtinMarks.find((item) => item.id === id)
	if (found) return t(found.label)
	if (id === 'ruby') return t('注音')
	if (id === 'speed') return t('变速')
	if (id === 'wait') return t('停顿')
	if (id === 'wave') return t('波浪')
	return id
}

export interface SentenceInspectorProps {
	sentence: SentenceLine | undefined
	sentenceIndex: number
	sentenceCount: number
	speakerNames: Readonly<Record<string, string>>
	savedRaw: string
	dirty: boolean
	busy: boolean
	expression: { lineId: string; current: string; choices: string[] } | undefined
	assetInfo: AssetLabelInfo
	customMarks: WorkSettings['customMarks']
	onUpdateLine(
		lineNumber: number,
		patch: {
			text?: string
			displayAs?: string
			kind?: SentenceKind
			speaker?: string | null
		},
	): void
	onInsertLine(lineNumber: number, position: 'above' | 'below'): void
	onDeleteLine(lineNumber: number): void
	onMoveLine(lineNumber: number, direction: 'up' | 'down'): void
	onChangeExpression(next: string): void
	onSave(): void
	onUndo(): void
	onAskAgent(sentence: SentenceLine): void
}

/**
 * 选中句检查器：句文只在这里出现一次。
 * 顶行是安静的 [旁白|对白|内心] 分段 + 说话人/表情下拉 + 行操作；
 * 文本域顶边贴 24px 标记工具条；底部是「第 N / M 句」与已有标记条。
 */
export function SentenceInspector({
	sentence,
	sentenceIndex,
	sentenceCount,
	speakerNames,
	savedRaw,
	dirty,
	busy,
	expression,
	assetInfo,
	customMarks,
	onUpdateLine,
	onInsertLine,
	onDeleteLine,
	onMoveLine,
	onChangeExpression,
	onSave,
	onUndo,
	onAskAgent,
}: SentenceInspectorProps) {
	const textRef = useRef<HTMLTextAreaElement>(null)
	const [activeMark, setActiveMark] = useState<number | null>(null)
	const [markEdits, setMarkEdits] = useState<Record<number, string>>({})
	const [paramEdits, setParamEdits] = useState<Record<number, string>>({})
	const [aliasOpen, setAliasOpen] = useState(false)

	const markSpans = sentence ? scanMarks(sentence.text) : []
	const customNames = Object.keys(customMarks)
	const lineDirty = !!sentence && sentence.raw !== savedRaw
	const lockedByOtherDirty = dirty && !lineDirty
	const fieldBusy = busy || lockedByOtherDirty

	const speakerOptions = Object.entries(speakerNames).map(([id, name]) => ({
		value: id,
		label: name,
	}))
	const speakerValue = sentence?.speaker ?? ''
	const showAlias =
		aliasOpen ||
		(sentence?.displayAs !== undefined && sentence.displayAs !== '')

	function clearMarkDrafts() {
		setMarkEdits({})
		setParamEdits({})
	}
	function wrapOrInsert(before: string, after: string) {
		if (!sentence || fieldBusy) return
		const el = textRef.current
		const start = el?.selectionStart ?? sentence.text.length
		const end = el?.selectionEnd ?? sentence.text.length
		const selected = sentence.text.slice(start, end)
		const nextText =
			sentence.text.slice(0, start) +
			before +
			selected +
			after +
			sentence.text.slice(end)
		onUpdateLine(sentence.lineNumber, { text: nextText })
		clearMarkDrafts()
		requestAnimationFrame(() => {
			if (!textRef.current) return
			textRef.current.focus()
			const caretStart = start + before.length
			const caretEnd = caretStart + selected.length
			textRef.current.setSelectionRange(caretStart, caretEnd)
		})
	}

	function insertWait() {
		if (!sentence || fieldBusy) return
		const tag = '{wait 0.4}'
		const el = textRef.current
		const at = el?.selectionEnd ?? sentence.text.length
		const nextText = sentence.text.slice(0, at) + tag + sentence.text.slice(at)
		onUpdateLine(sentence.lineNumber, { text: nextText })
		clearMarkDrafts()
		requestAnimationFrame(() => {
			if (!textRef.current) return
			textRef.current.focus()
			textRef.current.setSelectionRange(at + tag.length, at + tag.length)
		})
	}

	function applySpanEdit(index: number, span: MarkSpan, nextMark?: string) {
		if (!sentence) return
		const targetMark = nextMark ?? span.mark
		const nextInner = markEdits[index] ?? span.inner
		const nextParam = paramEdits[index] ?? span.param
		const nextText = rewriteMarkSpan(
			sentence.text,
			span,
			targetMark,
			nextParam,
			nextInner,
		)
		onUpdateLine(sentence.lineNumber, { text: nextText })
		clearMarkDrafts()
	}

	const kindOptions: { value: SentenceKind; label: string }[] = [
		{ value: 'narration', label: t('旁白') },
		{ value: 'dialogue', label: t('对白') },
		{ value: 'inner', label: t('内心') },
	]
	const kindValue: SentenceKind =
		sentence?.kind === 'caption' ? 'narration' : (sentence?.kind ?? 'narration')

	return (
		<section className="editor-inspector" aria-label={t('选中的句子')}>
			{sentence ? (
				<>
					<div className="editor-inspector-top">
						<div className="editor-kind-segment">
							{kindOptions.map((option) => (
								<button
									key={option.value}
									type="button"
									className="editor-kind-item"
									data-active={kindValue === option.value || undefined}
									disabled={fieldBusy}
									onClick={() =>
										onUpdateLine(sentence.lineNumber, {
											kind: option.value,
											speaker:
												option.value === 'narration'
													? null
													: (sentence.speaker ??
														speakerOptions[0]?.value ??
														null),
										})
									}
								>
									{option.label}
								</button>
							))}
						</div>
						{kindValue !== 'narration' && (
							<CompactSelect
								aria-label={t('说话人')}
								value={speakerValue}
								disabled={fieldBusy}
								onChange={(value) =>
									onUpdateLine(sentence.lineNumber, { speaker: value })
								}
								options={speakerOptions}
							/>
						)}
						{kindValue !== 'narration' && !showAlias && (
							<button
								type="button"
								className="editor-alias-reveal"
								disabled={fieldBusy}
								onClick={() => setAliasOpen(true)}
							>
								{t('以其他名字显示…')}
							</button>
						)}
						{kindValue !== 'narration' && showAlias && (
							<TextInput
								aria-label={t('显示名')}
								className="editor-alias-input"
								value={sentence.displayAs ?? ''}
								placeholder={
									sentence.speaker ? speakerNames[sentence.speaker] : undefined
								}
								disabled={fieldBusy}
								onChange={(value) =>
									onUpdateLine(sentence.lineNumber, { displayAs: value })
								}
							/>
						)}
						{expression && (
							<CompactSelect
								aria-label={t('表情')}
								value={expression.current}
								disabled={busy || dirty}
								onChange={onChangeExpression}
								options={expression.choices.map((id) => ({
									value: id,
									label:
										expressionLabel(id, assetInfo) ||
										humanizeSlug(id.split('/').pop() ?? ''),
								}))}
							/>
						)}
						<span className="editor-inspector-actions">
							<Tooltip text={t('上移一句')}>
								<IconButton
									icon={ArrowUp}
									size={28}
									iconSize={14}
									label={t('上移一句')}
									disabled={busy}
									onClick={() => onMoveLine(sentence.lineNumber, 'up')}
								/>
							</Tooltip>
							<Tooltip text={t('下移一句')}>
								<IconButton
									icon={ArrowDown}
									size={28}
									iconSize={14}
									label={t('下移一句')}
									disabled={busy}
									onClick={() => onMoveLine(sentence.lineNumber, 'down')}
								/>
							</Tooltip>
							<Dropdown
								label={t('插入')}
								className="editor-inspector-insert nl-btn"
								trigger={
									<Plus aria-hidden="true" size={14} strokeWidth={1.8} />
								}
								items={[
									{
										label: t('在上方插入一句'),
										icon: ArrowUp,
										disabled: busy,
										onSelect: () => onInsertLine(sentence.lineNumber, 'above'),
									},
									{
										label: t('在下方插入一句'),
										icon: ArrowDown,
										disabled: busy,
										onSelect: () => onInsertLine(sentence.lineNumber, 'below'),
									},
								]}
							/>
							<Tooltip text={t('删除这句')}>
								<IconButton
									icon={Trash2}
									size={28}
									iconSize={14}
									label={t('删除这句')}
									disabled={busy}
									onClick={() => onDeleteLine(sentence.lineNumber)}
								/>
							</Tooltip>
							<span className="editor-inspector-divider" />
							<Button
								size="sm"
								variant="ghost"
								icon={Sparkles}
								disabled={busy}
								onClick={() => onAskAgent(sentence)}
							>
								{t('问 Agent')}
							</Button>
						</span>
					</div>

					<div className="editor-inspector-editor">
						<div
							className="editor-marks editor-marks-attached"
							role="toolbar"
							aria-label={t('文本效果')}
						>
							{builtinMarks.map((mark) => (
								// biome-ignore lint/a11y/noStaticElementInteractions: mousedown 只是为了阻止文本域选区丢失，不承担交互
								<span
									key={mark.id}
									onMouseDown={(event) => event.preventDefault()}
								>
									<button
										type="button"
										className="editor-mark-btn"
										disabled={fieldBusy}
										onClick={() =>
											wrapOrInsert(`{${mark.id}}`, `{/${mark.id}}`)
										}
									>
										{t(mark.label)}
									</button>
								</span>
							))}
							{customNames.map((name) => (
								// biome-ignore lint/a11y/noStaticElementInteractions: mousedown 只是为了阻止文本域选区丢失，不承担交互
								<span
									key={name}
									onMouseDown={(event) => event.preventDefault()}
								>
									<button
										type="button"
										className="editor-mark-btn"
										disabled={fieldBusy}
										onClick={() => wrapOrInsert(`{${name}}`, `{/${name}}`)}
									>
										{markDisplayName(name)}
									</button>
								</span>
							))}
							{/* biome-ignore lint/a11y/noStaticElementInteractions: mousedown 只是为了阻止文本域选区丢失，不承担交互 */}
							<span onMouseDown={(event) => event.preventDefault()}>
								<Dropdown
									label={t('更多标记')}
									className="editor-inspector-moremarks nl-btn"
									trigger={
										<MoreHorizontal
											aria-hidden="true"
											size={14}
											strokeWidth={1.8}
										/>
									}
									items={[
										{
											label: t('注音'),
											icon: Languages,
											disabled: fieldBusy,
											onSelect: () => wrapOrInsert(t('{ruby 读音}'), '{/ruby}'),
										},
										{
											label: t('变速 ×0.6'),
											icon: Gauge,
											disabled: fieldBusy,
											onSelect: () => wrapOrInsert('{speed 0.6}', '{/speed}'),
										},
										{
											label: t('停顿 0.4 秒'),
											icon: Clock3,
											disabled: fieldBusy,
											onSelect: insertWait,
										},
									]}
								/>
							</span>
						</div>
						<div className="editor-textarea-wrap nl-scroll-host">
							<textarea
								ref={textRef}
								className="nl-input editor-textarea editor-textarea-attached nl-scroll-hidden"
								aria-label={t('文本')}
								rows={3}
								value={sentence.text}
								disabled={fieldBusy}
								onChange={(event) => {
									clearMarkDrafts()
									onUpdateLine(sentence.lineNumber, {
										text: event.target.value,
									})
								}}
								onKeyDown={(event) => {
									if (
										(event.metaKey || event.ctrlKey) &&
										event.key === 'Enter'
									) {
										event.preventDefault()
										if (lineDirty && sentence.text.trim() && sentence.lineId)
											onSave()
									} else if (
										(event.metaKey || event.ctrlKey) &&
										event.key.toLowerCase() === 'z' &&
										!event.shiftKey &&
										!dirty
									) {
										event.preventDefault()
										onUndo()
									}
								}}
							/>
							<OverlayScrollbar targetRef={textRef} />
						</div>
					</div>

					<div className="editor-inspector-foot">
						<span className="editor-inspector-counter tabular-nums">
							{t('第 {{index}} / {{count}} 句', {
								index: sentenceIndex + 1,
								count: sentenceCount,
							})}
						</span>
						{markSpans.length > 0 && (
							<div className="editor-mark-spans">
								{markSpans.map((span, index) => {
									const open = activeMark === index
									const summary =
										span.mark === 'wait'
											? t('停顿 {{seconds}} 秒', {
													seconds: span.param ?? '0.4',
												})
											: span.mark === 'ruby'
												? `${span.inner} · ${span.param ?? ''}`
												: span.mark === 'speed'
													? `${span.inner} · ×${span.param ?? '1'}`
													: span.inner
									const isParametric =
										span.mark === 'wait' ||
										span.mark === 'ruby' ||
										span.mark === 'speed'
									const innerValue = markEdits[index] ?? span.inner
									const paramValue = paramEdits[index] ?? span.param ?? ''
									const spanDirty =
										innerValue !== span.inner ||
										paramValue !== (span.param ?? '')
									return (
										<div
											key={`${span.start}-${span.mark}`}
											className="editor-mark-span"
											data-open={open || undefined}
										>
											<button
												type="button"
												className="editor-mark-span-toggle"
												aria-expanded={open}
												onClick={() => setActiveMark(open ? null : index)}
											>
												<Chip active={open}>{markDisplayName(span.mark)}</Chip>
												<span className="editor-mark-span-summary">
													{summary}
												</span>
												<ChevronDown
													aria-hidden="true"
													size={14}
													strokeWidth={1.8}
													className="nl-chevron"
													data-open={open ? 'true' : 'false'}
												/>
											</button>
											<Collapse open={open}>
												<div className="editor-mark-span-editor">
													{isParametric ? (
														<Chip>{markDisplayName(span.mark)}</Chip>
													) : (
														<CompactSelect
															aria-label={t('选择标记')}
															value={span.mark}
															disabled={fieldBusy}
															onChange={(nextMark) =>
																applySpanEdit(index, span, nextMark)
															}
															options={[
																...builtinMarks.map((item) => ({
																	value: item.id,
																	label: t(item.label),
																})),
																...customNames.map((name) => ({
																	value: name,
																	label: markDisplayName(name),
																})),
															]}
														/>
													)}
													{span.mark !== 'wait' && (
														<TextInput
															aria-label={t('标记文字')}
															value={innerValue}
															disabled={fieldBusy}
															onChange={(value) =>
																setMarkEdits((current) => ({
																	...current,
																	[index]: value,
																}))
															}
														/>
													)}
													{isParametric && (
														<TextInput
															aria-label={
																span.mark === 'ruby'
																	? t('读音')
																	: span.mark === 'speed'
																		? t('倍速')
																		: t('秒数')
															}
															className="editor-mark-param"
															value={paramValue}
															disabled={fieldBusy}
															onChange={(value) =>
																setParamEdits((current) => ({
																	...current,
																	[index]: value,
																}))
															}
														/>
													)}
													<Button
														size="sm"
														icon={Check}
														disabled={fieldBusy || !spanDirty}
														onClick={() => applySpanEdit(index, span)}
													>
														{t('应用')}
													</Button>
													<Tooltip text={t('移除标记')}>
														<IconButton
															icon={Trash2}
															size={28}
															iconSize={14}
															label={t('移除标记')}
															disabled={fieldBusy}
															onClick={() => {
																onUpdateLine(sentence.lineNumber, {
																	text: removeMarkSpan(sentence.text, span),
																})
																clearMarkDrafts()
																setActiveMark(null)
															}}
														/>
													</Tooltip>
												</div>
											</Collapse>
										</div>
									)
								})}
							</div>
						)}
					</div>
				</>
			) : (
				<p className="editor-inspector-empty">{t('选择一句开始编辑')}</p>
			)}
		</section>
	)
}
