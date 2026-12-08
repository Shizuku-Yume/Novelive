import { type CommandOutput, commandError } from '@novelive/creator/contract'
import {
	ArrowUpRight,
	Check,
	Expand,
	History,
	Library,
	Palette,
	RotateCcw,
	Sparkles,
	TriangleAlert,
} from 'lucide-react'
import { useCallback, useEffect, useRef, useState } from 'react'
import { useNavigate } from 'react-router-dom'
import {
	Banner,
	Button,
	ButtonLink,
	Card,
	CompactSelect,
	Details,
	IconButton,
	invalidateCachedQuery,
	Modal,
	SectionLabel,
	Textarea,
	useCachedQuery,
} from '../../components'
import { useToast } from '../../components/Toast'
import { scoped } from '../../i18n'
import { ProductionNotice } from '../production/ProductionNotice'
import { useStyles } from '../styles/api'
import { useWorkProduction } from '../work/WorkProduction'
import { CardHeader } from './CardHeader'
import { givenUpReasonCopy, rawGivenUpDetail } from './givenUpCopy'
import local from './StyleCard.module.css'
import type {
	CardProps,
	VisualCandidate,
	VisualGroup,
	VisualVersion,
} from './types'
import { useVisualCommands } from './useVisualCommands'

type Bible = CommandOutput<'bible.get'>

const t = scoped('visual')

/**
 * 画风卡（spec「视觉设定工作台」）：来源与自动选择理由、画风描述
 * （画风库来源时只读 + 本作补充）、无参考图时的警示与样张候选组。
 * 数据：快照 visual.style 给来源与理由；画风描述与参考图读作品设定集
 * （`bible.get` 的 styles 首条——与出图管线同一份事实）；本作补充经
 * `bible.patch` 写进同一条目的 description（既有写路径，不新增命令）。
 */
export function StyleCard({ workId, visual, card }: CardProps) {
	const final = card.status === 'final'
	const commands = useVisualCommands(workId)
	const navigate = useNavigate()
	const toast = useToast()
	const { project } = useWorkProduction()
	const { styles: libraryStyles } = useStyles()

	// 画风描述与参考图：设定集唯一事实源。bible.get 需要 volumeId——
	// 归属卷来自 library.list 投影（WorkProduction context）；投影还
	// 没到（装配中）时 key 为 null，查询不发起。
	const volumeId = project?.volumeId
	const queryKey = workId && volumeId ? `bible:${workId}:${volumeId}` : null
	const fetchBible = useCallback(async () => {
		if (!workId || !volumeId) throw new Error('missing target')
		return window.novelive.call('bible.get', { workId, volumeId }).promise
	}, [workId, volumeId])
	const { data: bible, mutate: reloadBible } = useCachedQuery<Bible>(
		queryKey,
		fetchBible,
	)
	const styleEntry = bible?.styles[0]

	// 本作补充是结构化字段（visual-direction 任务 08 修复轮）：库画风描述
	// 在绑定时复制进条目的 description（只读基底——出图拼装与界面同读
	// 这一段，库后续改动不影响已绑定的副本），这部作品的额外要求直读
	// 直写 `supplement`——不做前缀拆分拼合，库文本变动不会让补充失真。
	const storedDescription = styleEntry?.description ?? ''
	const isLibrary = visual.style.sourceKind === 'library'
	const supplement = isLibrary ? (styleEntry?.supplement ?? '') : ''

	// 参考图放大预览（与样张组同一 Modal 范式）。
	const [refPreview, setRefPreview] = useState<{
		path: string
		label: string
	} | null>(null)

	// 补充编辑：本地草稿 + 失焦保存（与作品设置抽屉一致的自动保存）。
	const [draft, setDraft] = useState<string | null>(null)
	const [saving, setSaving] = useState(false)
	const draftRef = useRef<string | null>(null)
	draftRef.current = draft
	// 描述随 bible.changed 重读后丢弃已保存的草稿（编辑中的保留）。
	useEffect(() => {
		if (draft !== null && draft === supplement) setDraft(null)
	}, [supplement, draft])

	async function saveSupplement() {
		const value = draftRef.current
		if (value === null || !bible || !styleEntry || !volumeId) return
		const trimmed = value.trim()
		if (trimmed === supplement) {
			setDraft(null)
			return
		}
		setSaving(true)
		try {
			await window.novelive.call('bible.patch', {
				workId,
				volumeId,
				category: 'styles',
				entryId: styleEntry.id,
				expectedRevision: bible.revision,
				changes: { supplement: trimmed },
			}).promise
			invalidateCachedQuery(queryKey ?? '')
			void reloadBible()
			setDraft(null)
			toast(t('已保存修改。'), Check)
		} catch (failure) {
			if (commandError.check(failure) && failure.code === 'stale_revision') {
				invalidateCachedQuery(queryKey ?? '')
				void reloadBible()
				toast(t('设定集已变更，请刷新后重试。'), TriangleAlert)
			} else {
				toast(t('保存失败，请重试。'), TriangleAlert)
			}
		} finally {
			setSaving(false)
		}
	}

	// 无参考图警示：快照标了 noReferenceImage，或来源本身就是纯文字兜底。
	const noReference =
		visual.style.noReferenceImage === true || visual.style.sourceKind === 'none'
	// 画风库来源但条目已被删除：不再链接 /styles/<id>（会落到不存在的
	// 详情页），改为警示条 + 去画风库重选（契约 styleMissing 字段）。
	const styleMissing =
		visual.style.sourceKind === 'library' && visual.style.styleMissing === true
	// 库为空且条目已被删：主操作是「新建画风」（库里已无可选），
	// 次要「改用自动选择」回到自动兜底（回到库来源之前的自动判定）。
	const libraryEmpty = styleMissing && (libraryStyles?.length ?? 0) === 0
	// 来源行（研究 §一）：自动选择 · 来源 · 因为…；来源库/插图/样张/无。
	const sourceKindLabel = {
		library: t('画风库'),
		illustration: t('原作彩图'),
		sample: t('画风样张'),
		none: t('仅文字'),
	}[visual.style.sourceKind]
	const sourceText = visual.style.sourceLabel
		? t('{{kind}}（{{label}}）', {
				kind: sourceKindLabel,
				label: visual.style.sourceLabel,
			})
		: sourceKindLabel

	// 样张组：cardId 'style' + costumeId 'sample'（契约 Revision fx-backend §1）。
	const sampleGroup = visual.groups.find(
		(group) => group.cardId === 'style' && group.costumeId === 'sample',
	)
	// 样张组已在画或已有候选：「画几张画风样张」退化为定位锚，文案
	// 换成「查看画风样张」说明这一按是滚动过去而不是又起一批。
	const hasSampleGroup =
		sampleGroup !== undefined &&
		(sampleGroup.versions.length > 0 || sampleGroup.drawing === true)
	const samplesRef = useRef<HTMLDivElement | null>(null)

	return (
		<section
			className={local.card}
			data-testid="style-card"
			aria-label={t('画风')}
		>
			<CardHeader
				workId={workId}
				visual={visual}
				card={card}
				title={t('画风')}
			/>
			<div className={local.body}>
				<div className={local.textColumn}>
					{/* 来源行：库来源用 Library 图标 + 画风名；自动来源用 Sparkles
					    + 来源 · 因为…（研究 §一——一行，不做横幅） */}
					<p className={local.source} data-testid="style-source">
						{visual.style.sourceKind === 'library' ? (
							<Library size={14} strokeWidth={1.8} aria-hidden="true" />
						) : (
							<Sparkles size={14} strokeWidth={1.8} aria-hidden="true" />
						)}
						<span>
							{visual.style.sourceKind === 'library'
								? t('你的选择 · {{source}}', { source: sourceText })
								: t('自动选择 · {{source}} · 因为{{reason}}', {
										source: sourceText,
										reason: visual.style.reason,
									})}
						</span>
					</p>

					{styleMissing && (
						<Banner
							kind="warning"
							className={local.warning}
							action={
								libraryEmpty ? (
									<span className={local.warningActions}>
										<ButtonLink
											variant="primary"
											size="sm"
											icon={Library}
											to="/styles?create=1"
											data-testid="style-go-library"
										>
											{t('新建画风')}
										</ButtonLink>
										<Button
											variant="secondary"
											size="sm"
											icon={Sparkles}
											data-testid="style-use-auto"
											onClick={() => navigate('/styles')}
										>
											{t('改用自动选择')}
										</Button>
									</span>
								) : (
									<ButtonLink
										variant="secondary"
										size="sm"
										icon={Library}
										to="/styles"
										data-testid="style-go-library"
									>
										{t('去画风库选择')}
									</ButtonLink>
								)
							}
						>
							<span data-testid="style-missing-warning">
								{t('画风库里的这套画风已被删除')}
							</span>
						</Banner>
					)}

					{!styleMissing && noReference && (
						<Banner
							kind="warning"
							className={local.warning}
							action={
								<span className={local.warningActions}>
									<Button
										variant="secondary"
										size="sm"
										icon={Library}
										data-testid="style-go-library"
										onClick={() => navigate('/styles')}
									>
										{t('去画风库新建')}
									</Button>
									<Button
										variant="secondary"
										size="sm"
										icon={Palette}
										data-testid="style-draw-samples"
										disabled={commands.busy || sampleGroup?.drawing === true}
										onClick={() => {
											// 样张组已有候选或正在画：按钮退化为定位锚（迭代
											// 走组内「在这张基础上改」）；组不存在或为空组
											// （准备批次失败/落地前已完成准备）才真正起批——
											// 05 接口的按需入口。
											if (hasSampleGroup) {
												samplesRef.current?.scrollIntoView({
													block: 'nearest',
													behavior: 'smooth',
												})
												return
											}
											void commands.drawSamples()
										}}
									>
										{hasSampleGroup ? t('查看画风样张') : t('画几张画风样张')}
									</Button>
								</span>
							}
						>
							<span data-testid="style-no-reference-warning">
								{t('没有参考图，画风会偏 AI 默认')}
							</span>
						</Banner>
					)}

					{/* 画风描述：画风库来源时只读 + 「在画风库中编辑」入口（右对齐
						在区块标题行，链向 /styles/<styleId>）+ 本作补充；
						描述为空时不渲染空卡片。 */}
					{isLibrary || storedDescription.trim() ? (
						<div className={local.block}>
							<div className={local.blockHead}>
								<SectionLabel>{t('画风描述')}</SectionLabel>
								{isLibrary && !styleMissing && visual.style.styleId ? (
									<ButtonLink
										variant="ghost"
										size="sm"
										icon={ArrowUpRight}
										to={`/styles/${visual.style.styleId}`}
										data-testid="style-edit-in-library"
									>
										{t('在画风库中编辑')}
									</ButtonLink>
								) : null}
							</div>
							{isLibrary ? (
								<>
									{storedDescription.trim() ? (
										<Card className={local.descriptionReadonly}>
											<p className={local.descriptionText}>
												{storedDescription}
											</p>
										</Card>
									) : null}
									{!final && (
										<div className={local.supplement}>
											<Textarea
												value={draft ?? supplement}
												onChange={setDraft}
												onBlur={() => void saveSupplement()}
												placeholder={t(
													'本作补充：写这部作品在画风上的额外要求。',
												)}
												rows={3}
												disabled={saving}
												aria-label={t('本作补充')}
												data-testid="style-supplement"
											/>
										</div>
									)}
									{final && supplement ? (
										<p className={local.supplementReadonly}>
											{t('本作补充：{{text}}', { text: supplement })}
										</p>
									) : null}
								</>
							) : (
								<Card className={local.descriptionReadonly}>
									<p className={local.descriptionText}>{storedDescription}</p>
								</Card>
							)}
						</div>
					) : null}
					{styleMissing && (
						<p className={local.missingHint}>
							{t('选好画风后这里显示描述与样张')}
						</p>
					)}
				</div>

				<div className={local.mediaColumn}>
					{/* 参考图（画风库样本/原作插图等选定来源的图）：大图不裁切、
						点开预览 Modal 放大检视（D-05）。 */}
					{styleEntry?.references && styleEntry.references.length > 0 ? (
						<div className={local.block}>
							<SectionLabel>{t('参考图')}</SectionLabel>
							<div className={local.refs}>
								{dedupeRefs(styleEntry.references)
									.slice(0, 6)
									.map((ref) => (
										<ReferenceThumb
											key={ref.path}
											path={ref.path}
											label={ref.description}
											onPreview={setRefPreview}
										/>
									))}
							</div>
						</div>
					) : null}

					{/* 画风样张候选组：无参考兜底路径的候选网格、重画与选用 */}
					<div ref={samplesRef} className={local.samplesAnchor}>
						{sampleGroup ? (
							<StyleSampleGroup
								workId={workId}
								group={sampleGroup}
								final={final}
								busy={commands.busy}
							/>
						) : noReference ? (
							<p className={local.sampleHint}>
								<Palette size={13} strokeWidth={1.8} aria-hidden="true" />
								{t('准备阶段会用书中主要角色画几张画风样张，完成后列在这里。')}
							</p>
						) : null}
					</div>
				</div>
			</div>
			<Modal
				open={refPreview !== null}
				title={refPreview?.label ?? ''}
				onClose={() => setRefPreview(null)}
				width={640}
				footer={
					<Button variant="ghost" onClick={() => setRefPreview(null)}>
						{t('关闭')}
					</Button>
				}
			>
				{refPreview ? (
					<div className={local.preview}>
						<img
							src={window.novelive.resourceUrl(refPreview.path)}
							alt={refPreview.label}
						/>
					</div>
				) : null}
			</Modal>
		</section>
	)
}

/** 参考图按路径去重（同一张图不会因来源标记重复出现两次）。 */
function dedupeRefs(refs: readonly { path: string; description: string }[]) {
	const seen = new Set<string>()
	return refs.filter((ref) => {
		if (seen.has(ref.path)) return false
		seen.add(ref.path)
		return true
	})
}

/** 参考图：与样张组同一查看范式（D-05）——横躺一排的大图（contain 不
 *  裁切、随槽宽 160–220px 高），点击图或 Expand IconButton 开预览 Modal
 *  放大；加载失败时退回安静的占位。 */
function ReferenceThumb({
	path,
	label,
	onPreview,
}: {
	path: string
	label: string
	onPreview(preview: { path: string; label: string }): void
}) {
	const [failed, setFailed] = useState(false)
	const url =
		typeof window.novelive?.resourceUrl === 'function'
			? window.novelive.resourceUrl(path)
			: undefined
	return (
		<div className={local.refThumb} title={label}>
			{url && !failed ? (
				<>
					<button
						type="button"
						className={local.refThumbButton}
						aria-label={label}
						onClick={() => onPreview({ path, label })}
					>
						<img
							src={url}
							alt={label}
							loading="lazy"
							decoding="async"
							onError={() => setFailed(true)}
						/>
					</button>
					<IconButton
						icon={Expand}
						label={t('放大预览 {{label}}', { label })}
						size={26}
						iconSize={13}
						className={local.refZoom}
						onClick={() => onPreview({ path, label })}
					/>
				</>
			) : (
				<span className={local.refFallback}>
					<Palette size={15} strokeWidth={1.8} aria-hidden="true" />
				</span>
			)}
		</div>
	)
}

/**
 * 画风样张候选组（05 接口）：候选网格 + 每张「在这张基础上改」与
 * 「用这张」（restoreVersion 把样张置为 current——样张不是人物立绘，
 * 恢复只动指针；定稿时经 chooseStyleSample 写进 bible/style.json）。
 * 移植自旧 ConfirmVisualPage 的组渲染逻辑，裁剪到样张组单组场景。
 */
function StyleSampleGroup({
	workId,
	group,
	final,
	busy,
}: {
	workId: string
	group: VisualGroup
	final: boolean
	busy: boolean
}) {
	const commands = useVisualCommands(workId)
	const toast = useToast()
	const [preview, setPreview] = useState<{
		cachePath: string
		label: string
	} | null>(null)
	const [redrawTarget, setRedrawTarget] = useState<{
		version: VisualVersion
		candidate: VisualCandidate
	} | null>(null)
	const [redrawNote, setRedrawNote] = useState('')
	const [redrawCount, setRedrawCount] = useState('2')
	const [expanded, setExpanded] = useState<number | null>(null)

	const latest = group.versions[group.versions.length - 1]
	const shownVersion = expanded ?? latest?.version ?? 0
	const version =
		group.versions.find((entry) => entry.version === shownVersion) ?? latest

	async function restore(versionNumber: number, candidateIndex: number) {
		const result = await commands.restore({
			cardId: group.cardId,
			costumeId: group.costumeId,
			version: versionNumber,
			candidateIndex,
		})
		if (result !== false) toast(t('已选中这张样张'), History)
	}

	async function redraw() {
		if (!redrawTarget || !redrawNote.trim()) return
		const result = await commands.redraw({
			cardId: group.cardId,
			costumeId: group.costumeId,
			baseVersion: redrawTarget.version.version,
			baseCandidateIndex: redrawTarget.candidate.candidateIndex,
			note: redrawNote.trim(),
			count: Number(redrawCount),
		})
		if (result !== false) {
			toast(t('候选已重出'), RotateCcw)
			setRedrawTarget(null)
			setRedrawNote('')
		}
	}

	const givenUp = group.autoRetryGivenUp
	const givenUpDetail = group.drawing ? undefined : rawGivenUpDetail(givenUp)

	if (!version) {
		// 首批样张在飞：快照投影的空版本组（drawing 标记）——候选项还没
		// 落库，网格无可渲染，但正在画的事实要看得见。
		if (group.drawing)
			return (
				<div className={local.block}>
					<SectionLabel>{t('画风样张')}</SectionLabel>
					<p className={local.drawingNote}>{t('正在重画…')}</p>
				</div>
			)
		return (
			<div className={local.block} data-testid="style-sample-empty-block">
				<SectionLabel>
					{t('画风样张')}
					{(group.failed ?? 0) > 0 && (
						<span className={local.failed}>
							{t('{{count}} 张失败', { count: group.failed ?? 0 })}
						</span>
					)}
				</SectionLabel>
				<ProductionNotice
					kind="warning"
					action={
						final ? undefined : (
							<span className={local.noticeActions}>
								<Button
									variant="secondary"
									size="sm"
									icon={RotateCcw}
									disabled={busy || commands.busy}
									data-testid="style-sample-retry"
									onClick={() => void commands.drawSamples()}
								>
									{t('重画')}
								</Button>
							</span>
						)
					}
				>
					<span role="status" data-testid="style-sample-empty">
						{group.error
							? t('上一次重画失败，可以换个修改意见再试。')
							: givenUp
								? givenUpReasonCopy(givenUp, 'sample')
								: t('还没有候选版本。')}
					</span>
				</ProductionNotice>
				{!group.error && givenUpDetail ? (
					<Details testId="style-sample-given-up-detail">
						<pre className={local.noticeDetail}>{givenUpDetail}</pre>
					</Details>
				) : null}
			</div>
		)
	}
	const older = group.versions.filter(
		(entry) => entry.version !== version.version,
	)
	return (
		<div className={local.block}>
			<SectionLabel>
				{t('画风样张')}
				{(group.failed ?? 0) > 0 && (
					<span className={local.failed}>
						{t('{{count}} 张失败', { count: group.failed ?? 0 })}
					</span>
				)}
			</SectionLabel>
			{group.drawing ? (
				<p className={local.drawingNote}>{t('正在重画…')}</p>
			) : null}
			{group.error ? (
				<Banner kind="error" className={local.warning}>
					{t('上一次重画失败，可以换个修改意见再试。')}
				</Banner>
			) : null}
			{!group.error && !group.drawing && givenUp ? (
				<>
					<ProductionNotice
						kind="warning"
						action={
							final ? undefined : (
								<span className={local.noticeActions}>
									<Button
										variant="ghost"
										size="sm"
										icon={RotateCcw}
										disabled={busy || commands.busy}
										data-testid="style-sample-retry"
										onClick={() => void commands.drawSamples()}
									>
										{t('重出失败的候选')}
									</Button>
								</span>
							)
						}
					>
						<span role="status" data-testid="style-sample-given-up">
							{givenUpReasonCopy(givenUp, 'sample')}
						</span>
					</ProductionNotice>
					{givenUpDetail ? (
						<Details testId="style-sample-given-up-detail">
							<pre className={local.noticeDetail}>{givenUpDetail}</pre>
						</Details>
					) : null}
				</>
			) : null}
			{version.note ? (
				<p className={local.versionNote}>
					{t('修改意见：{{note}}', { note: version.note })}
				</p>
			) : null}
			<div className={local.grid}>
				{version.candidates.map((candidate) => {
					const label = t('方案 {{value}}', {
						value: candidate.candidateIndex,
					})
					const current =
						group.current?.version === version.version &&
						group.current.candidateIndex === candidate.candidateIndex
					return (
						<div key={candidate.candidateIndex} className={local.cell}>
							<div
								className={local.thumb}
								data-selected={current}
								data-testid={`candidate-sample-${version.version}-${candidate.candidateIndex}`}
							>
								<button
									type="button"
									className={local.thumbButton}
									onClick={() =>
										setPreview({ cachePath: candidate.cachePath, label })
									}
									aria-label={label}
								>
									<img
										src={window.novelive.resourceUrl(candidate.cachePath)}
										alt=""
									/>
									<span className={local.caption}>
										{label}
										{current && <Check size={14} aria-hidden="true" />}
									</span>
								</button>
								<IconButton
									icon={Expand}
									label={t('放大预览 {{label}}', { label })}
									size={26}
									iconSize={13}
									className={local.zoom}
									onClick={() =>
										setPreview({ cachePath: candidate.cachePath, label })
									}
								/>
								{current && (
									<span className={local.badge} aria-hidden="true">
										<Check size={13} strokeWidth={1.8} />
									</span>
								)}
							</div>
							{!final && (
								<div className={local.cellActions}>
									<button
										type="button"
										className={local.action}
										disabled={busy || group.drawing === true}
										onClick={() => {
											setRedrawTarget({ version, candidate })
											setRedrawNote('')
											setRedrawCount('2')
										}}
									>
										<RotateCcw aria-hidden="true" size={13} strokeWidth={1.8} />
										{t('在这张基础上改')}
									</button>
									{!current && (
										<button
											type="button"
											className={`${local.action} ${local.actionPrimary}`}
											disabled={busy}
											onClick={() =>
												void restore(version.version, candidate.candidateIndex)
											}
										>
											<History aria-hidden="true" size={13} strokeWidth={1.8} />
											{t('用这张')}
										</button>
									)}
								</div>
							)}
						</div>
					)
				})}
			</div>
			{older.length > 0 && (
				<div className={local.versionRow}>
					<CompactSelect
						value={String(version.version)}
						onChange={(next) => setExpanded(Number(next))}
						options={[...group.versions]
							.sort((a, b) => b.version - a.version)
							.map((entry) => ({
								value: String(entry.version),
								label:
									entry.version === latest?.version
										? t('版本 {{value}}（最新）', { value: entry.version })
										: t('版本 {{value}}', { value: entry.version }),
							}))}
						aria-label={t('版本历史')}
					/>
				</div>
			)}
			<Modal
				open={preview !== null}
				title={preview?.label ?? ''}
				onClose={() => setPreview(null)}
				width={640}
				footer={
					<Button variant="ghost" onClick={() => setPreview(null)}>
						{t('关闭')}
					</Button>
				}
			>
				{preview ? (
					<div className={local.preview}>
						<img
							src={window.novelive.resourceUrl(preview.cachePath)}
							alt={preview.label}
						/>
					</div>
				) : null}
			</Modal>
			<Modal
				open={redrawTarget !== null}
				title={t('在这张基础上改')}
				onClose={() => setRedrawTarget(null)}
				footer={
					<>
						<Button variant="ghost" onClick={() => setRedrawTarget(null)}>
							{t('关闭')}
						</Button>
						<Button
							variant="primary"
							icon={RotateCcw}
							disabled={busy || !redrawNote.trim()}
							onClick={() => void redraw()}
						>
							{t('重画')}
						</Button>
					</>
				}
			>
				{redrawTarget ? (
					<div className={local.redrawBody}>
						<div className={local.preview}>
							<img
								src={window.novelive.resourceUrl(
									redrawTarget.candidate.cachePath,
								)}
								alt={t('基底候选')}
							/>
						</div>
						<Textarea
							value={redrawNote}
							onChange={setRedrawNote}
							placeholder={t('要写哪里不对、改成什么样。')}
							rows={3}
							aria-label={t('修改意见')}
						/>
						<CompactSelect
							value={redrawCount}
							onChange={setRedrawCount}
							options={['1', '2', '3', '4'].map((value) => ({
								value,
								label: t('重画 {{value}} 张', { value }),
							}))}
							aria-label={t('重画张数')}
						/>
					</div>
				) : null}
			</Modal>
		</div>
	)
}
