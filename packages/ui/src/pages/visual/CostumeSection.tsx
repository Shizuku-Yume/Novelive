import { Check, RotateCcw, Square } from 'lucide-react'
import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { Button, Spinner } from '../../components/Button'
import { Card, SectionLabel } from '../../components/Card'
import { Details } from '../../components/Feedback'
import { CompactSelect, Textarea } from '../../components/Form'
import { ActionProgressLine } from '../../components/regenerate/useRegenerate'
import { localizedMessage } from '../../format/errors'
import { scoped } from '../../i18n'
import { ProductionNotice } from '../production/ProductionNotice'
import { useWorkProduction } from '../work/WorkProduction'
import styles from './CharacterCard.module.css'
import { givenUpReasonCopy, rawGivenUpDetail } from './givenUpCopy'
import type { VisualGroup } from './types'
import { useVisualCommands } from './useVisualCommands'

const t = scoped('visual')

/** 单行起步、随输入自适应增高的修改意见框（研究 §一「单行自适应
 *  Textarea」）：量高模式与 Agent 输入框同一实现（scrollHeight 上下限
 *  夹取），上限后内部滚动——多行输入框的滚动条交给全局 nl-scroll 兜底。 */
function AutoGrowTextarea({
	value,
	onChange,
	...rest
}: Omit<
	React.TextareaHTMLAttributes<HTMLTextAreaElement>,
	'value' | 'onChange'
> & {
	value: string
	onChange(next: string): void
}) {
	const wrapper = useRef<HTMLSpanElement>(null)
	// biome-ignore lint/correctness/useExhaustiveDependencies: 文字变化时重新量高
	useLayoutEffect(() => {
		// 共享 Textarea 不透传 ref 类型——经包裹层取到唯一的 textarea
		// 节点量高（组件复用规则优先：样式全套共享，这里只量尺寸）。
		const node = wrapper.current?.querySelector('textarea')
		if (!node) return
		node.style.height = '36px'
		node.style.height = `${Math.min(Math.max(node.scrollHeight, 36), 120)}px`
	}, [value])
	return (
		<span ref={wrapper} className={styles.redrawNoteGrow}>
			<Textarea {...rest} rows={1} value={value} onChange={onChange} />
		</span>
	)
}

function isCurrent(
	group: VisualGroup,
	version: number,
	candidateIndex: number,
): boolean {
	return (
		group.current?.version === version &&
		group.current.candidateIndex === candidateIndex
	)
}

/**
 * 一套造型的候选区块（角色卡的造型区，一套造型一块）：
 * - 候选网格一行 3 张，radio 选用——「选用」即恢复该候选为生效基准
 *   （restoreVersion 与初次采用同一文件安装路径）；当前生效的候选带
 *   对勾角标。
 * - 底部「在这张基础上改」行：48px 基底缩略图 + 自适应修改意见 +
 *   张数（1–4）+ 重画按钮。基底是「当前选中的候选」（radio 选谁改谁）。
 * - 重画进行中：被改的候选缩略图上叠 shimmerOverlay + Spinner，下方
 *   ActionProgressLine + 停止（停止即放弃这次重画——命令早已返回，
 *   后台批次由 production.stop 语义中止；界面侧只撤掉进行态）。
 * - 失败候选计数（group.failed）以 ProductionNotice warning 透出，
 *   附「重出失败的候选」——重画入口与「在这张基础上改」同一条命令，
 *   失败重出用最新版第一张为基底、空意见是说不通的，所以这里沿用
 *   当前选中基底与创作者写的意见；没有意见时按钮禁用。
 *
 * 定稿后重画行隐藏、失败提示保留（它是事实）；选用 radio 不随定稿禁用——
 * 选用就是 restoreVersion，是定稿后唯一有效的改选通道：finalizeCard 装的
 * 是「每组最新版第一张」，定稿后改选只能靠 restore（后端不拦 final 卡，
 * 契约盒带驱动的正是 finalize → restore → 章节出图读恢复后的安装）。
 * 真正被定稿约束的是重画类编辑（redraw 写新版本），不是生效指针移动。
 */
export function CostumeSection({
	workId,
	group,
	readonly,
}: {
	workId: string
	group: VisualGroup
	/** 卡已定稿：重画类编辑隐藏；选用 radio 仍可点（恢复语义见上）。 */
	readonly: boolean
}) {
	const commands = useVisualCommands(workId)
	const { run } = useWorkProduction()

	const [note, setNote] = useState('')
	const [count, setCount] = useState('2')
	// 本地进行态：重画命令返回后由快照 group.drawing 接管；startedAt 只服务
	// ActionProgressLine 的计时——后台批次不带逐组 progress 事件，经过时间
	// 是诚实的进度信息（与 useRegenerate 无计数时的回落同一语义）。
	const [startedAt, setStartedAt] = useState<string | null>(null)

	const latest = group.versions[group.versions.length - 1]
	const drawing = group.drawing === true
	const showProgress = drawing || startedAt !== null

	// 快照的 drawing 消失（批次完成/失败/停止）时收掉本地进行态。
	useEffect(() => {
		if (!drawing && startedAt !== null) setStartedAt(null)
	}, [drawing, startedAt])

	// 选中的基底候选：组的 current 指针指向的那张；未选（草稿初始）
	// 用最新版第一张——「在这张基础上改」永远有一个确定的基底。
	const baseVersion = group.current
		? group.versions.find((entry) => entry.version === group.current?.version)
		: latest
	const baseCandidate =
		baseVersion?.candidates.find(
			(candidate) =>
				group.current !== undefined &&
				candidate.candidateIndex === group.current.candidateIndex,
		) ?? baseVersion?.candidates[0]

	async function restore(version: number, candidateIndex: number) {
		await commands.restore({
			cardId: group.cardId,
			costumeId: group.costumeId,
			version,
			candidateIndex,
		})
	}

	async function redraw() {
		if (!baseVersion || !baseCandidate || !note.trim()) return
		const input = {
			cardId: group.cardId,
			costumeId: group.costumeId,
			baseVersion: baseVersion.version,
			baseCandidateIndex: baseCandidate.candidateIndex,
			note: note.trim(),
			count: Number(count),
		}
		const started = new Date().toISOString()
		const result = await commands.redraw(input)
		if (result !== false) {
			setStartedAt(started)
			setNote('')
		}
	}

	function stop() {
		// 重画批次是命令返回后的后台出图：它的中止控制器挂在作品会话上，
		// 逐组停止走 production.stop 的 cardId+costumeId 成对输入——只中止
		// 这一组的重画，不打断作品的其他生产（队列、准备、别的批次）。
		void run('production.stop', {
			workId,
			cardId: group.cardId,
			costumeId: group.costumeId,
		})
	}

	const failed = group.failed ?? 0
	const givenUp = group.autoRetryGivenUp
	const givenUpDetail = group.drawing ? undefined : rawGivenUpDetail(givenUp)
	// 空组（W2-04 界面侧）：批次整组失败/崩溃后一张候选都没落下时
	// 原来什么都不渲染——界面内没有可发现的恢复路径，定稿又被后端
	// 「还没有候选」挡住。这里渲染可见的重画入口：走 redrawCandidates
	// 同一命令，基底缺失时后端按首批语义起批（prepareRedraw 的空组
	// 放行，与本组件「在这张基础上改」同一条车道）。
	if (!latest) {
		return (
			<fieldset
				className={styles.costume}
				data-testid={`costume-block-${group.costumeId}`}
				aria-label={group.costumeName ?? group.costumeId}
			>
				<legend className={styles.costumeHeader}>
					<span className={styles.costumeTitle}>
						<SectionLabel>{group.costumeName ?? t('造型')}</SectionLabel>
						{failed > 0 && (
							<span className={styles.costumeFailed}>
								{t('{{count}} 张失败', { count: failed })}
							</span>
						)}
					</span>
				</legend>
				<ProductionNotice
					kind="warning"
					action={
						readonly || group.drawing === true ? undefined : (
							<span className={styles.noticeActions}>
								<Button
									variant="secondary"
									size="sm"
									icon={RotateCcw}
									disabled={commands.busy}
									data-testid={`costume-retry-${group.costumeId}`}
									onClick={() => {
										const input = {
											cardId: group.cardId,
											costumeId: group.costumeId,
											baseVersion: 1,
											baseCandidateIndex: 1,
											// 空组重试没有修改意见可写——note 留空，后端按首批
											// 语义起批并代写默认意见（prepareRedraw 的空组放行）。
											note: note.trim(),
											count: Number(count),
										}
										void commands.redraw(input).then((result) => {
											if (result !== false) {
												setStartedAt(new Date().toISOString())
												setNote('')
											}
										})
									}}
								>
									{t('重新画这套造型的候选')}
								</Button>
							</span>
						)
					}
				>
					<span role="status" data-testid={`costume-empty-${group.costumeId}`}>
						{group.drawing === true
							? t('这套造型的候选正在画。')
							: givenUp
								? givenUpReasonCopy(givenUp)
								: t('这套造型还没有画出来的候选。')}
					</span>
				</ProductionNotice>
				{givenUpDetail ? (
					<Details testId={`costume-given-up-detail-${group.costumeId}`}>
						<pre className={styles.noticeDetail}>{givenUpDetail}</pre>
					</Details>
				) : null}
			</fieldset>
		)
	}

	const redrawDisabled =
		readonly || commands.busy || drawing || !note.trim() || !baseCandidate

	return (
		<fieldset
			className={styles.costume}
			data-testid={`costume-block-${group.costumeId}`}
			aria-label={group.costumeName ?? group.costumeId}
		>
			<legend className={styles.costumeHeader}>
				<span className={styles.costumeTitle}>
					<SectionLabel>{group.costumeName ?? t('造型')}</SectionLabel>
					{failed > 0 && (
						<span className={styles.costumeFailed}>
							{t('{{count}} 张失败', { count: failed })}
						</span>
					)}
				</span>
			</legend>

			{latest.note ? (
				<p className={styles.versionNote}>
					{t('修改意见：{{note}}', { note: latest.note })}
				</p>
			) : null}

			<Card className={styles.grid}>
				{latest.candidates.map((candidate) => {
					const current = isCurrent(
						group,
						latest.version,
						candidate.candidateIndex,
					)
					const label = t('方案 {{value}}', {
						value: candidate.candidateIndex,
					})
					const isBase =
						baseVersion?.version === latest.version &&
						baseCandidate?.candidateIndex === candidate.candidateIndex
					return (
						<div
							key={candidate.candidateIndex}
							className={styles.candidate}
							data-selected={current || undefined}
							data-testid={`candidate-${group.costumeId}-${latest.version}-${candidate.candidateIndex}`}
						>
							<label className={styles.candidateLabel}>
								<input
									type="radio"
									name={`costume-${group.cardId}-${group.costumeId}`}
									checked={current}
									disabled={commands.busy}
									aria-label={label}
									onChange={() =>
										void restore(latest.version, candidate.candidateIndex)
									}
								/>
								<img
									src={window.novelive.resourceUrl(candidate.cachePath)}
									alt={label}
									decoding="async"
								/>
								<span className={styles.candidateCaption}>
									{label}
									{current && <Check size={14} aria-hidden="true" />}
								</span>
							</label>
							{current ? (
								<span className={styles.candidateBadge} aria-hidden="true">
									<Check size={13} strokeWidth={1.8} />
								</span>
							) : (
								<span className={styles.candidateCircle} aria-hidden="true" />
							)}
							{showProgress && isBase && (
								<span className={styles.shimmerOverlay}>
									<span className={styles.shimmerContent}>
										<Spinner size={14} />
										<span className={`ink-shimmer ${styles.shimmerText}`}>
											{t('正在重画')}
										</span>
									</span>
								</span>
							)}
						</div>
					)
				})}
			</Card>

			<p
				className={styles.selectionHint}
				data-testid={`costume-selection-hint-${group.costumeId}`}
			>
				{group.current
					? t('已选用方案 {{value}} · 点其他方案可以改选', {
							value: group.current.candidateIndex,
						})
					: t('点一张选用 · 不选时定稿将采用方案 1')}
			</p>

			{group.error && (
				<ProductionNotice kind="warning">
					<span role="status">
						{localizedMessage(group.error)
							? t('这次重画失败了：{{message}}', {
									message: localizedMessage(group.error),
								})
							: t('这次重画失败了，可以换个修改意见再试。')}
					</span>
				</ProductionNotice>
			)}
			{!group.error && !drawing && givenUp && (
				<>
					<ProductionNotice
						kind="warning"
						action={
							readonly ? undefined : (
								<span className={styles.noticeActions}>
									<Button
										variant="ghost"
										size="sm"
										icon={RotateCcw}
										disabled={redrawDisabled}
										onClick={() => void redraw()}
									>
										{t('重出失败的候选')}
									</Button>
								</span>
							)
						}
					>
						<span
							role="status"
							data-testid={`costume-given-up-${group.costumeId}`}
						>
							{givenUpReasonCopy(givenUp)}
						</span>
					</ProductionNotice>
					{givenUpDetail ? (
						<Details testId={`costume-given-up-detail-${group.costumeId}`}>
							<pre className={styles.noticeDetail}>{givenUpDetail}</pre>
						</Details>
					) : null}
				</>
			)}
			{failed > 0 && !group.error && (drawing || !givenUp) && (
				<ProductionNotice
					kind="warning"
					action={
						readonly ? undefined : (
							<span className={styles.noticeActions}>
								<Button
									variant="ghost"
									size="sm"
									icon={RotateCcw}
									disabled={redrawDisabled}
									onClick={() => void redraw()}
								>
									{t('重出失败的候选')}
								</Button>
							</span>
						)
					}
				>
					<span role="status">
						{t('{{count}} 张候选没有画出来。', { count: failed })}
					</span>
				</ProductionNotice>
			)}

			{!readonly &&
				(showProgress ? (
					<div className={styles.redrawProgress}>
						<ActionProgressLine
							turns={0}
							tokens={0}
							startedAt={startedAt ?? new Date().toISOString()}
						/>
						<Button variant="secondary" size="sm" icon={Square} onClick={stop}>
							{t('停止')}
						</Button>
					</div>
				) : (
					<div className={styles.redrawRow}>
						<span className={styles.redrawThumb}>
							{baseCandidate ? (
								<img
									src={window.novelive.resourceUrl(baseCandidate.cachePath)}
									alt={t('基底候选')}
									decoding="async"
								/>
							) : null}
						</span>
						<span className={styles.redrawNote}>
							<AutoGrowTextarea
								value={note}
								onChange={setNote}
								placeholder={t('在这张基础上改：写哪里不对、改成什么样。')}
								aria-label={t('修改意见')}
								data-testid={`costume-redraw-note-${group.costumeId}`}
							/>
						</span>
						<CompactSelect
							value={count}
							onChange={setCount}
							aria-label={t('重画张数')}
							options={['1', '2', '3', '4'].map((value) => ({
								value,
								label: t('{{value}} 张', { value }),
							}))}
						/>
						<Button
							variant="primary"
							size="sm"
							icon={RotateCcw}
							disabled={redrawDisabled}
							data-testid={`costume-redraw-submit-${group.costumeId}`}
							onClick={() => void redraw()}
						>
							{t('重画')}
						</Button>
					</div>
				))}
		</fieldset>
	)
}
