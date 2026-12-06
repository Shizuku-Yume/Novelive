import type { ProductionSnapshot } from '@novelive/creator/contract'
import {
	ArrowLeft,
	Check,
	CircleCheck,
	Ellipsis,
	Expand,
	History,
	Lock,
	LockOpen,
	Palette,
	RotateCcw,
	TriangleAlert,
} from 'lucide-react'
import { useEffect, useState } from 'react'
import { useNavigate } from 'react-router-dom'
import { Button, buttonClasses, IconButton } from '../../components/Button'
import { Card, SectionLabel } from '../../components/Card'
import { Dropdown } from '../../components/Dropdown'
import { ConfirmDialog } from '../../components/Extended'
import { CompactSelect, Textarea } from '../../components/Form'
import { Modal } from '../../components/Modal'
import { EmptyState, Page } from '../../components/Page'
import { useToast } from '../../components/Toast'
import { formatVolumeLabel } from '../../format/chapter'
import { formatErrorText, humanizeError } from '../../format/errors'
import { scoped } from '../../i18n'
import { workRoute } from '../../routes/production'
import { PreparationPanel } from '../production/PreparationPanel'
import { ProductionNotice } from '../production/ProductionNotice'
import { useWorkProduction } from '../work/WorkProduction'
import local from './Confirm.module.css'

const t = scoped('confirm')

type Visual = NonNullable<ProductionSnapshot['visual']>
type Group = Visual['groups'][number]
type Version = Group['versions'][number]
type VersionCandidate = Version['candidates'][number]

interface PreviewTarget {
	cachePath: string
	label: string
	subtitle: string
}

/** 一张候选图：点击放大预览；「当前生效」角标跟着组的 current 指针。 */
function CandidateThumb({
	cachePath,
	label,
	current,
	onPreview,
}: {
	cachePath: string
	label: string
	current: boolean
	onPreview(): void
}) {
	return (
		<div className={local.thumb} data-selected={current}>
			<button
				type="button"
				className={local.thumbLabel}
				onClick={onPreview}
				aria-label={label}
			>
				<img src={window.novelive.resourceUrl(cachePath)} alt="" />
				<span className={local.caption}>
					{label}
					{current && <Check size={16} aria-hidden="true" />}
				</span>
			</button>
			<IconButton
				icon={Expand}
				label={t('放大预览 {{label}}', { label })}
				size={26}
				iconSize={13}
				className={local.zoom}
				onClick={onPreview}
			/>
			{current && (
				<span className={local.badge} aria-hidden="true">
					<Check size={13} strokeWidth={1.8} />
				</span>
			)}
		</div>
	)
}

export function ConfirmVisualPage() {
	const { snapshot } = useWorkProduction()
	const navigate = useNavigate()
	const visual = snapshot.visual
	if (visual) return <VisualWorkbench visual={visual} />
	// 候选还在生成（或准备失败/停止在候选之前）时，工作台迟早会有内容：
	// 渲染准备进度而不是一条死路空态（GATE-1 / CNF-2）。
	if (snapshot.preparation && snapshot.preparation.status !== 'done')
		return (
			<Page title={t('视觉设定')}>
				<div className={local.flow}>
					<PreparationPanel />
					{snapshot.preparation.status === 'running' ? (
						<EmptyState
							icon={Palette}
							text={t('候选还在生成，完成后这里会列出每张卡。')}
						/>
					) : (
						<EmptyState
							icon={Palette}
							text={t('准备完成后，视觉设定的候选会列在这里。')}
						/>
					)}
				</div>
			</Page>
		)
	return (
		<Page title={t('视觉设定')}>
			<EmptyState
				icon={Palette}
				text={t('目前没有视觉设定候选。')}
				actions={
					<Button
						variant="primary"
						onClick={() => navigate(workRoute('work', snapshot.workId))}
					>
						{t('返回概览')}
					</Button>
				}
			/>
		</Page>
	)
}

/** 组标题：角色组用角色名 · 造型名，画风样张组用固定名；名字缺失退回序数，绝不显示内部 id。 */
function groupTitle(group: Group, index: number) {
	if (group.cardId === 'style') return t('画风样张')
	const character =
		group.characterName ?? t('角色 {{value}}', { value: index + 1 })
	const costume = group.costumeName ?? t('造型 {{value}}', { value: index + 1 })
	return `${character} · ${costume}`
}

function isCurrent(group: Group, version: number, candidateIndex: number) {
	return (
		group.current?.version === version &&
		group.current.candidateIndex === candidateIndex
	)
}

function latestVersion(group: Group): Version | undefined {
	return group.versions[group.versions.length - 1]
}

function VisualWorkbench({ visual }: { visual: Visual }) {
	const { snapshot, run, pending, project, actionError, clearActionError } =
		useWorkProduction()
	const busy =
		pending('production.finalizeCard') ||
		pending('production.reopenCard') ||
		pending('production.redrawCandidates') ||
		pending('production.restoreVersion')
	const navigate = useNavigate()
	const toast = useToast()
	const workId = snapshot.workId
	const [preview, setPreview] = useState<PreviewTarget | null>(null)
	const [redrawTarget, setRedrawTarget] = useState<{
		group: Group
		version: Version
		candidate: VersionCandidate
	} | null>(null)
	const [redrawNote, setRedrawNote] = useState('')
	const [redrawCount, setRedrawCount] = useState('2')
	const [chapterStarted, setChapterStarted] = useState(false)
	const [expanded, setExpanded] = useState<Record<string, number>>({})

	// 操作失败一律 toast（不替换页面），与制作页同一收口；文案经 humanizeError
	// 本地化——机器码与英文原文不进正文。
	useEffect(() => {
		if (!actionError) return
		const failure = humanizeError(actionError.error)
		toast(formatErrorText(failure), TriangleAlert)
		clearActionError()
	}, [actionError, toast, clearActionError])

	const cardOf = (cardId: string) =>
		visual.cards.find((card) => card.cardId === cardId)
	const keyOf = (group: Group) => `${group.cardId}/${group.costumeId}`

	async function finalize(cardId: string) {
		clearActionError()
		const before = visual.gates.firstChapterReady
		const result = await run('production.finalizeCard', { workId, cardId })
		if (!result) return
		// 「触发开工的那次定稿弹确认」（规格）：这次定稿让放行条件首次成立时
		// 弹确认让创作者选择去留——确认只是提示不是闸门，制作不等确认。
		// 开工后工作台不退役（卡行持久，开工后仍可回来调整未定稿的卡），
		// 所以返回快照里 visual 恒在；`?? true` 只兜底工作台整棵消失的边界。
		if (!before && (result.visual?.gates.firstChapterReady ?? true)) {
			setChapterStarted(true)
		} else {
			toast(t('已定稿'), CircleCheck)
		}
	}

	async function reopen(cardId: string) {
		clearActionError()
		if (await run('production.reopenCard', { workId, cardId }))
			toast(t('已重开为草稿'), LockOpen)
	}

	async function restore(
		group: Group,
		version: number,
		candidateIndex: number,
	) {
		clearActionError()
		if (
			await run('production.restoreVersion', {
				workId,
				cardId: group.cardId,
				costumeId: group.costumeId,
				version,
				candidateIndex,
			})
		)
			toast(t('已恢复这一版'), History)
	}

	async function redraw() {
		if (!redrawTarget || !redrawNote.trim()) return
		const { group, version, candidate } = redrawTarget
		clearActionError()
		const ok = await run('production.redrawCandidates', {
			workId,
			cardId: group.cardId,
			costumeId: group.costumeId,
			baseVersion: version.version,
			baseCandidateIndex: candidate.candidateIndex,
			note: redrawNote.trim(),
			count: Number(redrawCount),
		})
		if (ok) {
			toast(t('候选已重出'), RotateCcw)
			setRedrawTarget(null)
			setRedrawNote('')
		}
	}

	const styleCard = cardOf('style')
	const characterCards = visual.cards.filter(
		(card) => card.kind === 'character',
	)
	const groupsOf = (cardId: string) =>
		visual.groups.filter((group) => group.cardId === cardId)

	return (
		<Page
			eyebrow={
				project
					? `${t('{{series}} · {{volume}}', {
							series: project.seriesTitle,
							volume: formatVolumeLabel({ index: project.volumeIndex }),
						})} · ${t('视觉设定')}`
					: t('视觉设定')
			}
			title={
				snapshot.title ? `${snapshot.title} · ${t('视觉设定')}` : t('视觉设定')
			}
			actions={
				<Dropdown
					label={t('更多')}
					className={buttonClasses('ghost')}
					trigger={
						<>
							<Ellipsis aria-hidden="true" size={16} />
							{t('更多')}
						</>
					}
					items={[
						{
							label: t('回作品页'),
							icon: ArrowLeft,
							onSelect: () => navigate(workRoute('work', workId)),
						},
					]}
				/>
			}
		>
			<div className={local.flow}>
				{visual.gates.firstChapterReady ? (
					<ProductionNotice kind="info">
						<span role="status">
							{t('画风和第一章主要角色全部定稿，第一章已在制作。')}
						</span>
					</ProductionNotice>
				) : null}
				{styleCard && (
					<CardSection
						title={t('画风')}
						status={styleCard.status}
						summary={visual.style.reason}
						busy={busy}
						onFinalize={() => void finalize('style')}
						onReopen={() => void reopen('style')}
					>
						{groupsOf('style').map((group, index) => (
							<GroupBlock
								key={keyOf(group)}
								group={group}
								index={index}
								busy={busy}
								expanded={expanded}
								setExpanded={setExpanded}
								onPreview={setPreview}
								onRedraw={(version, candidate) => {
									setRedrawTarget({ group, version, candidate })
									setRedrawNote('')
									setRedrawCount('2')
								}}
								onRestore={restore}
							/>
						))}
						{visual.mainVisual ? (
							<div className={local.mainVisualRow}>
								<SectionLabel>{t('主视觉')}</SectionLabel>
								<CandidateThumb
									cachePath={visual.mainVisual.cachePath}
									label={t('主视觉')}
									current={false}
									onPreview={() =>
										setPreview({
											cachePath: visual.mainVisual?.cachePath ?? '',
											label: t('主视觉'),
											subtitle: t('用于作品主色和书库封面'),
										})
									}
								/>
							</div>
						) : visual.mainVisualPending ? (
							<p className={local.pendingNote}>{t('主视觉绘制中…')}</p>
						) : null}
					</CardSection>
				)}
				{characterCards.map((card) => {
					const groups = groupsOf(card.cardId)
					const first = groups[0]
					const name =
						first?.characterName ??
						t('角色 {{value}}', {
							value: characterCards.indexOf(card) + 1,
						})
					return (
						<CardSection
							key={card.cardId}
							title={
								card.firstChapter
									? t('{{name}}（第一章主要角色）', { name })
									: name
							}
							status={card.status}
							busy={busy}
							onFinalize={() => void finalize(card.cardId)}
							onReopen={() => void reopen(card.cardId)}
						>
							{groups.map((group, index) => (
								<GroupBlock
									key={keyOf(group)}
									group={group}
									index={index}
									busy={busy}
									expanded={expanded}
									setExpanded={setExpanded}
									onPreview={setPreview}
									onRedraw={(version, candidate) => {
										setRedrawTarget({ group, version, candidate })
										setRedrawNote('')
										setRedrawCount('2')
									}}
									onRestore={restore}
								/>
							))}
						</CardSection>
					)
				})}
			</div>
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
					<div className={local.flow}>
						<div className={local.preview}>
							<img
								src={window.novelive.resourceUrl(preview.cachePath)}
								alt={preview.label}
							/>
						</div>
						<div className={local.previewMeta}>
							<span
								className={`label-caps label-caps-zh ${local.previewSubtitle}`}
							>
								{preview.subtitle}
							</span>
						</div>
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
					<div className={local.flow}>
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
			<ConfirmDialog
				open={chapterStarted}
				title={t('第一章开始制作')}
				message={t(
					'画风和第一章主要角色全部定稿，第一章已经开始制作。其余角色和造型还可以继续在这里调整。',
				)}
				confirmLabel={t('去制作页')}
				cancelLabel={t('留下')}
				onConfirm={() => {
					setChapterStarted(false)
					navigate(workRoute('production', workId))
				}}
				onCancel={() => setChapterStarted(false)}
			/>
		</Page>
	)
}

/** 一张卡（画风 / 角色）：头部是名称 + 草稿/定稿状态与切换按钮，下面是这套卡的各组候选。 */
function CardSection({
	title,
	status,
	summary,
	busy,
	onFinalize,
	onReopen,
	children,
}: {
	title: string
	status: 'draft' | 'final'
	summary?: string
	busy: boolean
	onFinalize(): void
	onReopen(): void
	children: React.ReactNode
}) {
	return (
		<section className={local.section} aria-label={title}>
			<div className={local.cardHead}>
				<div>
					<SectionLabel>{title}</SectionLabel>
					{summary ? <p className={local.cardReason}>{summary}</p> : null}
				</div>
				<div className={local.cardStatus}>
					{status === 'final' ? (
						<>
							<span className={local.statusFinal}>
								<Lock size={13} strokeWidth={1.8} aria-hidden="true" />
								{t('已定稿')}
							</span>
							<Button
								variant="ghost"
								size="sm"
								icon={LockOpen}
								disabled={busy}
								onClick={onReopen}
							>
								{t('重开')}
							</Button>
						</>
					) : (
						<>
							<span className={local.statusDraft}>{t('草稿')}</span>
							<Button
								size="sm"
								icon={CircleCheck}
								disabled={busy}
								onClick={onFinalize}
							>
								{t('定稿')}
							</Button>
						</>
					)}
				</div>
			</div>
			{children}
		</section>
	)
}

/** 一套造型（或画风样张）的候选版本：默认展开最新版，旧版收进版本历史。 */
function GroupBlock({
	group,
	index,
	busy,
	expanded,
	setExpanded,
	onPreview,
	onRedraw,
	onRestore,
}: {
	group: Group
	index: number
	busy: boolean
	expanded: Record<string, number>
	setExpanded: React.Dispatch<React.SetStateAction<Record<string, number>>>
	onPreview(target: PreviewTarget): void
	onRedraw(version: Version, candidate: VersionCandidate): void
	onRestore(group: Group, version: number, candidateIndex: number): void
}) {
	const key = `${group.cardId}/${group.costumeId}`
	const names = groupTitle(group, index)
	const latest = latestVersion(group)
	const shownVersion = expanded[key] ?? latest?.version ?? 0
	const version =
		group.versions.find((entry) => entry.version === shownVersion) ?? latest
	if (!version) return null
	const older = group.versions.filter(
		(entry) => entry.version !== version.version,
	)
	return (
		<fieldset className={local.outfit} aria-label={names} disabled={busy}>
			<legend className={local.outfitHeader}>
				<SectionLabel>
					{names}
					{(group.failed ?? 0) > 0 && (
						<span className={local.outfitFailed}>
							{t('{{count}} 张失败', { count: group.failed ?? 0 })}
						</span>
					)}
				</SectionLabel>
				{group.drawing ? (
					<span className={local.drawingNote}>{t('正在重画…')}</span>
				) : null}
			</legend>
			{version.note ? (
				<p className={local.versionNote}>
					{t('修改意见：{{note}}', { note: version.note })}
				</p>
			) : null}
			<Card className={`${local.cardBody} ${local.grid}`}>
				{version.candidates.map((candidate) => {
					const label = t('方案 {{value}}', {
						value: candidate.candidateIndex,
					})
					const current = isCurrent(
						group,
						version.version,
						candidate.candidateIndex,
					)
					return (
						<div key={candidate.candidateIndex} className={local.candidateCell}>
							<CandidateThumb
								cachePath={candidate.cachePath}
								label={label}
								current={current}
								onPreview={() =>
									onPreview({
										cachePath: candidate.cachePath,
										label,
										subtitle: names,
									})
								}
							/>
							<div className={local.candidateActions}>
								<button
									type="button"
									className={local.outfitRegen}
									disabled={busy || group.drawing === true}
									onClick={() => onRedraw(version, candidate)}
								>
									<RotateCcw aria-hidden="true" size={13} strokeWidth={1.8} />
									{t('在这张基础上改')}
								</button>
								{!current && (
									<button
										type="button"
										className={local.outfitRegen}
										disabled={busy}
										onClick={() =>
											onRestore(
												group,
												version.version,
												candidate.candidateIndex,
											)
										}
									>
										<History aria-hidden="true" size={13} strokeWidth={1.8} />
										{t('用这张')}
									</button>
								)}
							</div>
						</div>
					)
				})}
			</Card>
			{older.length > 0 && (
				<div className={local.versionRow}>
					<CompactSelect
						value={String(version.version)}
						onChange={(next) =>
							setExpanded((map) => ({ ...map, [key]: Number(next) }))
						}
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
		</fieldset>
	)
}
