import type { RewriteProposal } from '@novelive/creator/contract'
import type { WorkSettings } from '@novelive/format/model'
import { Check, Square, WandSparkles } from 'lucide-react'
import { Button, Spinner } from '../../components/Button'
import { Chip } from '../../components/Card'
import { Checkbox, Skeleton } from '../../components/Extended'
import { Details, ErrorNotice } from '../../components/Feedback'
import { TextInput } from '../../components/Form'
import { Modal } from '../../components/Modal'
import { ActionProgressLine } from '../../components/regenerate/useRegenerate'
import { formatParagraphLabel } from '../../format/chapter'
import { msg, scoped } from '../../i18n'
import { describeDirective } from './directive-display'
import { type AssetLabelInfo, speakerDisplayName } from './display'
import { RichText } from './RichText'
import { parseSentenceLines } from './sentence-lines'

const t = scoped('editor')

const hunkKindLabel: Record<string, string> = {
	dialogue: msg('对白'),
	inner: msg('内心独白'),
	narration: msg('旁白'),
	caption: msg('字幕'),
}

export interface RewriteModalProps {
	open: boolean
	instruction: string
	sourceParagraph?: { id: string; text: string }
	proposal: RewriteProposal | undefined
	selected: readonly string[]
	loading: boolean
	error: { text: string; detail?: string } | undefined
	dirty: boolean
	busy: boolean
	speakerNames: Readonly<Record<string, string>>
	customMarks: WorkSettings['customMarks']
	/** 被重写场景当前保存的 NVS 文本，用来推导「第 N 句」。 */
	sceneNvs: string
	/** 设定集资产名查找表，用来人类化演出指令里的素材键。 */
	assetInfo: AssetLabelInfo
	onInstructionChange(value: string): void
	onToggleHunk(hunkId: string, checked: boolean): void
	onGenerate(): void
	onApply(): void
	onClose(): void
	/** 重写进度（action.progress）：生成中显示轮次/tokens/用时。 */
	progress?: { turns: number; tokens: number; startedAt: string } | null
	/** 停止：取消在飞行的重写运行（ED-5），仅生成中有意义。 */
	onStop?(): void
}

function HunkText({
	lines,
	customMarks,
	assetInfo,
}: {
	lines: string[]
	customMarks: WorkSettings['customMarks']
	assetInfo: AssetLabelInfo
}) {
	return (
		<>
			{lines.map((rawLine, index) => {
				const parsed = parseSentenceLines(rawLine)[0]
				const occurrences = lines
					.slice(0, index)
					.filter((l) => l === rawLine).length
				const key = occurrences > 0 ? `${rawLine}#${occurrences}` : rawLine
				const directive = parsed
					? undefined
					: describeDirective(rawLine, assetInfo)
				if (!parsed && !directive)
					// 无法人类化的指令行：整条收进折叠详情，不作主文本
					return (
						<Details key={key} summary={t('详细信息')}>
							{rawLine}
						</Details>
					)
				return (
					<span key={key} className="editor-hunk-line">
						{parsed ? (
							<RichText
								src={parsed.text}
								base="list"
								customMarks={customMarks}
							/>
						) : (
							<span className="editor-hunk-note">{directive}</span>
						)}
					</span>
				)
			})}
		</>
	)
}

/**
 * 重写差异在场景里的位置：能定位到具体句子时是「第 M 句」，
 * 纯新增（hunk 没有 before 行）时是「第 M 句之后」；都定位
 * 不到时返回空串，标题里舍弃这一段。
 */
function hunkPosition(
	hunk: RewriteProposal['hunks'][number],
	sceneNvs: string,
): string {
	const sentences = parseSentenceLines(sceneNvs)
	// 演出指令 hunk 的位置锚是它自己的句子行（directiveBeat）：before 全是
	// 指令行没有句子 id，afterLineId 对指令 hunk 没有定位意义，只有按
	// directiveBeat 找到所属的句子才能给出「第 M 句」的位置上下文。
	// 行尾指令块（directiveBeat null）定位在场景末尾。
	if (hunk.directiveBeat !== undefined) {
		if (hunk.directiveBeat === null) return t('场景末尾')
		const index = sentences.findIndex(
			(line) => line.lineId === hunk.directiveBeat,
		)
		if (index >= 0) return t('第 {{index}} 句', { index: index + 1 })
		return ''
	}
	const firstBefore = hunk.before.length
		? parseSentenceLines(hunk.before[0])[0]?.lineId
		: undefined
	if (firstBefore) {
		const index = sentences.findIndex((line) => line.lineId === firstBefore)
		if (index >= 0) return t('第 {{index}} 句', { index: index + 1 })
	}
	if (!hunk.before.length && hunk.afterLineId) {
		const index = sentences.findIndex(
			(line) => line.lineId === hunk.afterLineId,
		)
		if (index >= 0) return t('第 {{index}} 句之后', { index: index + 1 })
	}
	return ''
}

export function RewriteModal({
	open,
	instruction,
	sourceParagraph,
	proposal,
	selected,
	loading,
	error,
	dirty,
	busy,
	speakerNames,
	customMarks,
	sceneNvs,
	assetInfo,
	onInstructionChange,
	onToggleHunk,
	onGenerate,
	onApply,
	onClose,
	progress,
	onStop,
}: RewriteModalProps) {
	return (
		<Modal
			open={open}
			title={t('让 Agent 重写本场景')}
			onClose={onClose}
			width={640}
			closeDisabled={busy}
		>
			{error ? (
				<ErrorNotice
					className="editor-error"
					message={error.text}
					detail={error.detail}
				/>
			) : null}
			{sourceParagraph ? (
				<div className="editor-source-excerpt">{sourceParagraph.text}</div>
			) : null}
			{!proposal ? (
				<form
					className="editor-rewrite-form"
					onSubmit={(event) => {
						event.preventDefault()
						onGenerate()
					}}
				>
					<TextInput
						aria-label={t('重写要求')}
						value={instruction}
						onChange={onInstructionChange}
						placeholder={t('例如：节奏更快，保留所有演出指令')}
						disabled={busy || loading}
					/>
					{loading ? (
						<div className="editor-rewrite-loading">
							<div className="editor-rewrite-loading-status">
								<Spinner size={14} />
								<span className="ink-shimmer">
									{t('正在按指令重写本场景…')}
								</span>
							</div>
							{progress ? (
								<ActionProgressLine
									turns={progress.turns}
									tokens={progress.tokens}
									startedAt={progress.startedAt}
								/>
							) : null}
							<Skeleton width="88%" height={14} />
							<Skeleton width="72%" height={14} />
							<Skeleton width="94%" height={14} />
						</div>
					) : null}
					<div className="editor-rewrite-actions">
						{loading && onStop ? (
							<Button variant="secondary" icon={Square} onClick={onStop}>
								{t('停止')}
							</Button>
						) : (
							<Button variant="ghost" onClick={onClose}>
								{t('取消重写')}
							</Button>
						)}
						<Button
							type="submit"
							variant="primary"
							icon={WandSparkles}
							loading={loading}
							disabled={!instruction.trim() || dirty || busy}
						>
							{t('重写场景')}
						</Button>
					</div>
				</form>
			) : null}
			{proposal ? (
				<section className="editor-diffs" aria-label={t('重写差异')}>
					<div className="editor-diffs-head">
						<span className="editor-diffs-summary">
							{t('共 {{count}} 处改动', {
								count: proposal.hunks.length,
							})}
						</span>
						{instruction.trim() ? (
							<Chip active>{t('已应用自定义指令')}</Chip>
						) : null}
					</div>
					{proposal.hunks.map((hunk, hunkIndex) => {
						// 演出指令差异（ED-4）：directiveBeat 标记的 hunk 只改方向行，
						// 标题固定为「演出指令」，不按句子类型归类。
						const directiveHunk = hunk.directiveBeat !== undefined
						const beforeLines = parseSentenceLines(hunk.before.join('\n'))
						const firstLine =
							beforeLines[0] ?? parseSentenceLines(hunk.after.join('\n'))[0]
						const kindText = directiveHunk
							? t('演出指令')
							: firstLine
								? t(hunkKindLabel[firstLine.kind] ?? msg('文本'))
								: ''
						const speaker =
							!directiveHunk && firstLine?.speaker
								? speakerDisplayName(speakerNames, firstLine.speaker)
								: ''
						const position = hunkPosition(hunk, sceneNvs)
						return (
							<div key={hunk.id} className="glass-panel editor-hunk-card">
								<Checkbox
									checked={selected.includes(hunk.id)}
									disabled={busy}
									onChange={(checked) => onToggleHunk(hunk.id, checked)}
									className="editor-hunk-check"
									label={
										<span className="editor-hunk-body">
											<span className="label-caps label-caps-zh editor-hunk-head">
												{t('第 {{index}} 处', { index: hunkIndex + 1 })}
												{kindText ? ` · ${kindText}` : ''}
												{speaker ? ` · ${speaker}` : ''}
												{position ? ` · ${position}` : ''}
											</span>
											{hunk.before.length ? (
												<span className="editor-hunk-old">
													<HunkText
														lines={hunk.before}
														customMarks={customMarks}
														assetInfo={assetInfo}
													/>
												</span>
											) : null}
											{hunk.after.length ? (
												<span className="editor-hunk-new">
													<HunkText
														lines={hunk.after}
														customMarks={customMarks}
														assetInfo={assetInfo}
													/>
												</span>
											) : null}
										</span>
									}
								/>
							</div>
						)
					})}
					<div className="editor-diffs-foot">
						<Button variant="ghost" onClick={onClose}>
							{t('取消重写')}
						</Button>
						<Button
							variant="primary"
							icon={Check}
							disabled={!selected.length || dirty || busy}
							loading={busy}
							onClick={onApply}
						>
							{t('应用勾选差异（{{count}}）', { count: selected.length })}
						</Button>
					</div>
				</section>
			) : null}
		</Modal>
	)
}

export interface SourceRewriteModalProps {
	paragraph: { id: string; text: string } | null
	instruction: string
	busy: boolean
	onInstructionChange(v: string): void
	onClose(): void
	onConfirm(): void
}

export function SourceRewriteModal({
	paragraph,
	instruction,
	busy,
	onInstructionChange,
	onClose,
	onConfirm,
}: SourceRewriteModalProps) {
	return (
		<Modal
			open={paragraph !== null}
			title={t('让 Agent 按这段原文修改')}
			onClose={onClose}
			footer={
				<>
					<Button variant="ghost" onClick={onClose}>
						{t('取消')}
					</Button>
					<Button
						variant="primary"
						icon={WandSparkles}
						disabled={busy}
						onClick={onConfirm}
					>
						{t('生成修改')}
					</Button>
				</>
			}
		>
			{paragraph ? (
				<div className="editor-source-rewrite-body">
					<div className="editor-source-excerpt">
						{formatParagraphLabel(paragraph.id) ? (
							<span className="label-caps label-caps-zh editor-source-excerpt-label">
								{formatParagraphLabel(paragraph.id)}
							</span>
						) : null}
						{paragraph.text}
					</div>
					<TextInput
						aria-label={t('补充要求')}
						value={instruction}
						onChange={onInstructionChange}
						placeholder={t('补充要求（可选）：比如更贴近原文、只改对白')}
					/>
				</div>
			) : null}
		</Modal>
	)
}
