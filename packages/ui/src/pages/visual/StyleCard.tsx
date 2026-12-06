import { type CommandOutput, commandError } from '@novelive/creator/contract'
import {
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
import { Link, useNavigate } from 'react-router-dom'
import {
	Banner,
	Button,
	Card,
	CompactSelect,
	IconButton,
	invalidateCachedQuery,
	Modal,
	SectionLabel,
	Textarea,
	useCachedQuery,
} from '../../components'
import { useToast } from '../../components/Toast'
import { scoped } from '../../i18n'
import { useStyles } from '../styles/api'
import { useWorkProduction } from '../work/WorkProduction'
import { CardHeader } from './CardHeader'
import local from './StyleCard.module.css'
import type {
	CardProps,
	VisualCandidate,
	VisualGroup,
	VisualVersion,
} from './types'
import { useVisualCommands } from './useVisualCommands'

const t = scoped('visual')

type Bible = CommandOutput<'bible.get'>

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

	// 本作补充的拆分：绑定画风库时描述是库里「生效描述」的快照副本，
	// 补充追加在副本之后（空行分隔）。基底取库里当前的生效描述——
	// 库条目查不到（库被删、非库来源）时整段存文就是基底，补充为空。
	// 这是 bible.patch 既有写路径上的界面层合成，不新增命令。
	const { styles: libraryStyles } = useStyles()
	const libraryStyle =
		visual.style.sourceKind === 'library'
			? libraryStyles?.find((entry) => entry.id === visual.style.sourceLabel)
			: undefined
	const libraryText = (() => {
		if (!libraryStyle) return undefined
		const user = libraryStyle.userDescription.trim()
		const generated = libraryStyle.generatedDescription.trim()
		if (!user) return generated
		if (!generated) return user
		if (generated.includes(user)) return generated
		return `${user}\n${generated}`
	})()
	const storedDescription = styleEntry?.description ?? ''
	const isLibrary = visual.style.sourceKind === 'library'
	const baseDescription = (() => {
		if (!isLibrary) return ''
		if (libraryText && storedDescription.startsWith(libraryText))
			return libraryText
		// 库文本对不上（库后来改过、快照是旧版本）：整段当基底，
		// 补充为空——创作者看到的只读文本与出图用的描述一致。
		return storedDescription
	})()
	const supplement = (() => {
		if (!isLibrary || !storedDescription) return ''
		if (!storedDescription.startsWith(baseDescription)) return ''
		const rest = storedDescription.slice(baseDescription.length).trim()
		return rest
	})()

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
		const description = trimmed
			? `${baseDescription}\n\n${trimmed}`
			: baseDescription
		setSaving(true)
		try {
			await window.novelive.call('bible.patch', {
				workId,
				volumeId,
				category: 'styles',
				entryId: styleEntry.id,
				expectedRevision: bible.revision,
				changes: { description },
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
	// 「画几张画风样张」是定位锚不是触发器——样张由准备阶段自动起批，
	// 按钮把候选组滚动进视野（还没画出来时滚到提示行）。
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
				{/* 来源行：自动选择 · 来源 · 因为…（研究 §一——一行，不做横幅） */}
				<p className={local.source} data-testid="style-source">
					<Sparkles size={14} strokeWidth={1.8} aria-hidden="true" />
					<span>
						{visual.style.sourceKind === 'library'
							? t('你的选择 · {{source}}', { source: sourceText })
							: t('自动选择 · {{source}} · 因为{{reason}}', {
									source: sourceText,
									reason: visual.style.reason,
								})}
					</span>
				</p>

				{noReference && (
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
									onClick={() =>
										samplesRef.current?.scrollIntoView({
											block: 'nearest',
											behavior: 'smooth',
										})
									}
								>
									{t('画几张画风样张')}
								</Button>
							</span>
						}
					>
						<span data-testid="style-no-reference-warning">
							{t('没有参考图，画风会偏 AI 默认')}
						</span>
					</Banner>
				)}

				{/* 画风描述：画风库来源时只读 + 「在画风库中编辑」链接 + 本作补充 */}
				{isLibrary || storedDescription ? (
					<div className={local.block}>
						<SectionLabel>{t('画风描述')}</SectionLabel>
						{isLibrary ? (
							<>
								<Card className={local.descriptionReadonly}>
									<p className={local.descriptionText}>
										{baseDescription || storedDescription}
									</p>
								</Card>
								{visual.style.sourceLabel ? (
									<Link
										className={local.libraryLink}
										to={`/styles/${visual.style.sourceLabel}`}
									>
										{t('在画风库中编辑')}
									</Link>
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

				{/* 参考图缩略图（画风库样本/原作插图等选定来源的图） */}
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

/** 参考图缩略图：工程内路径经 resourceUrl 直出，失败时退回安静的占位。 */
function ReferenceThumb({ path, label }: { path: string; label: string }) {
	const [failed, setFailed] = useState(false)
	const url =
		typeof window.novelive?.resourceUrl === 'function'
			? window.novelive.resourceUrl(path)
			: undefined
	return (
		<div className={local.refThumb} title={label}>
			{url && !failed ? (
				<img
					src={url}
					alt={label}
					loading="lazy"
					decoding="async"
					onError={() => setFailed(true)}
				/>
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

	if (!version) return null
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
							<div className={local.thumb} data-selected={current}>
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
											className={local.action}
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
