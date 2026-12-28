import type {
	DirectionGroup,
	DirectionNeed,
	DirectionProposal,
	DirectionRequest,
	DirectionSaved,
} from '@novelive/creator/contract'
import { type ReactNode, useLayoutEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { useTranslation } from 'react-i18next'
import { humanizeError } from '../../format/errors'
import {
	Button,
	CandidateCompare,
	Checkbox,
	ConfirmDialog,
	Details,
	ProgressMeter,
	SectionLabel,
	StatusWord,
	ZoomTile,
} from '../../kit'
import {
	afterDrawing,
	imageAuthorization,
	needsVerification,
	requestedImages,
	selectable,
	selectImage,
	type Target,
} from './artSelection'
import s from './DirectionArt.module.css'
import { assetUrl, type Editor, type Scene } from './document'
import {
	drawImages,
	type OpenPlan,
	stopDrawing,
	useArtPlans,
} from './useArtPlans'

type ResumeProps = {
	workId: string
	chapterId: string
	scenes: Scene[]
	disabled: boolean
	onResume: (plan: OpenPlan) => void
}

function Reload({ error, reload }: { error: string; reload: () => void }) {
	const { t } = useTranslation('script')
	return (
		<div role="alert" className={s.artActions}>
			{error}
			<Button size="sm" onClick={reload}>
				{t('刷新进度')}
			</Button>
		</div>
	)
}

export function ResumeArt(props: ResumeProps) {
	return <ChapterArt key={`${props.workId}:${props.chapterId}`} {...props} />
}

function ChapterArt({
	workId,
	chapterId,
	scenes,
	disabled,
	onResume,
}: ResumeProps) {
	const { t } = useTranslation('script')
	const [plans, setPlans] = useState<OpenPlan[]>([])
	const { error, reload } = useArtPlans(workId, chapterId, true, setPlans)
	return (
		<>
			{error && <Reload error={error} reload={reload} />}
			{plans.map((snapshot) => {
				const { plan, drawing } = snapshot
				const scene = scenes.find((item) => item.sceneId === plan.sceneId)
				const number = (id: string) =>
					scene ? scene.lines.findIndex((l) => l.id === id) + 1 : 0
				const start = number(plan.fromLineId)
				const end = number(plan.toLineId)
				const lines =
					start && end
						? t('第 {{n}} 行', { n: start === end ? start : `${start}–${end}` })
						: t('台词已改动')
				const targets = plan.art.targets
				const count = targets.filter((item) => item.status === 'ready').length
				const status = drawing
					? t('绘制中')
					: targets.some((item) => !selectable(item) || needsVerification(item))
						? t('需要处理')
						: t('已画好 {{count}} 张', { count })
				return (
					<Button
						key={plan.art.planId}
						variant="unstyled"
						className={s.resume}
						data-testid="direction-art-resume"
						disabled={disabled}
						onClick={() => onResume(snapshot)}
					>
						<span>
							{[scene?.title, lines, status].filter(Boolean).join(' · ')}
						</span>
						<span className={s.meta}>
							{plan.needArt.map((need) => need.name).join(t('、'))}
						</span>
					</Button>
				)
			})}
		</>
	)
}

type Props = {
	proposal: DirectionProposal
	request: DirectionRequest
	registry: Editor['registry']
	lineNumber: (lineId: string) => number
	selected: number[]
	resuming?: string[]
	onSelect: (selection: number[]) => void
	onUpdate: (next: DirectionProposal, selection?: number[]) => void
	onDismiss: () => void
	disabled: boolean
	stale: boolean
	onBusy: (busy: boolean) => void
	flush: () => Promise<void>
	renderDetails: (group: DirectionGroup) => ReactNode
	footer: HTMLDivElement | null
	compareHost: HTMLDivElement | null
	onComparing: (close?: () => void) => void
}

function reference(registry: Editor['registry'], need: DirectionNeed) {
	if (!need.baseAssetId) return
	const entry = registry.entries.find((item) => item.id === need.baseAssetId)
	return entry && assetUrl(entry.path)
}

function aspect(need: DirectionNeed) {
	return need.kind === 'pose'
		? 'portrait'
		: need.kind === 'expression'
			? 'expression'
			: 'scene'
}

function PictureDescription({ text, drawn }: { text: string; drawn: boolean }) {
	const { t } = useTranslation('script')
	const summary = drawn ? '' : (text.match(/^.{1,48}/u)?.[0] ?? text)
	const abbreviated = summary.length < text.length
	return (
		<>
			{!drawn && (
				<span className={s.description}>
					{t('将画：{{description}}', {
						description: abbreviated ? `${summary}…` : summary,
					})}
				</span>
			)}
			{(drawn || abbreviated) && (
				<Details
					className={s.pictureDetails}
					size="compact"
					summary={t('画面细节')}
				>
					<span className={s.pictureText}>{text}</span>
				</Details>
			)}
		</>
	)
}

export function DirectionArt(props: Props) {
	const { art } = props.proposal
	return art ? <ArtPlan {...props} key={art.planId} art={art} /> : null
}

function ArtPlan({
	art,
	proposal,
	request,
	registry,
	lineNumber,
	selected,
	resuming,
	onSelect,
	onUpdate,
	onDismiss,
	disabled,
	stale,
	onBusy,
	flush,
	renderDetails,
	footer,
	compareHost,
	onComparing,
}: Props & { art: DirectionSaved['art'] }) {
	const { t } = useTranslation('script')
	const {
		workId,
		chapterId,
		sceneId,
		fromLineId,
		toLineId,
		baseRevision,
		scenes,
	} = request
	const { groups, needArt } = proposal
	const { planId, revision } = art
	const [order, confirm] = useState<Target[] | 'dismiss'>()
	const [comparing, compare] = useState<string>()
	const [progress, setProgress] = useState<Target[]>()
	const [action, setAction] = useState<
		'flush' | 'draw' | 'dismiss' | 'arrange'
	>()
	const [error, report] = useState<string>()
	const [conflict, setConflict] = useState(false)
	const live = useRef(false)
	const pending = useRef(false)
	const drawing = action === 'draw' || resuming !== undefined
	const busy = !!action || drawing
	const locked = disabled || busy
	const rearrange = stale || conflict
	const targets = progress ?? art.targets
	const missing = requestedImages(groups, selected, targets)
	const failed = targets.filter((item) => item.status === 'failed')
	const drawingCount = targets.filter(
		(item) => item.status !== 'missing' || missing.includes(item),
	).length
	const ready = targets.filter((item) => item.status === 'ready')
	const current = needArt.find((item) => item.assetId === comparing)
	const candidate =
		current &&
		targets.find((item) => item.assetId === current.assetId)?.cachePath
	const base = current && reference(registry, current)
	const comparingNow = !!(current && candidate && compareHost)
	const chosen = (id: string) => selected.some((i) => groups[i].artId === id)
	const choose = (id: string, checked: boolean) =>
		onSelect(selectImage(groups, selected, id, checked))
	const kind = {
		pose: t('姿势'),
		expression: t('表情'),
		cg: t('剧情插图'),
		background: t('背景'),
	}
	const status = {
		missing: t('待画'),
		drawing: t('绘制中'),
		ready: t('已画好'),
		failed: t('未画成'),
		unknown: t('结果待核实'),
		changed: t('图片已失效'),
	}

	useLayoutEffect(() => {
		live.current = true
		return () => {
			live.current = false
		}
	}, [])
	useLayoutEffect(() => {
		onBusy(busy)
		return () => onBusy(false)
	}, [busy, onBusy])
	useLayoutEffect(() => {
		if (!comparingNow) return
		onComparing(() => compare(undefined))
		return () => onComparing()
	}, [comparingNow, onComparing])

	function finish(plan: DirectionSaved, ids: string[]) {
		setProgress(undefined)
		const next = afterDrawing(plan.groups, selected, plan.art.targets, ids)
		onUpdate({ ...plan, scenes }, next)
	}
	const poll = useArtPlans(workId, chapterId, drawing, (plans) => {
		const snapshot = plans.find((item) => item.plan.art.planId === planId)
		if (!snapshot) return
		if (pending.current || snapshot.drawing)
			setProgress(snapshot.plan.art.targets)
		else finish(snapshot.plan, resuming ?? [])
	})

	async function run(
		command: 'arrange' | 'dismiss' | 'draw',
		items: Target[] = [],
	) {
		if (locked || pending.current) return
		pending.current = true
		confirm(undefined)
		compare(undefined)
		report(undefined)
		setAction(command === 'draw' ? 'flush' : command)
		const binding = { workId, chapterId, planId, revision }
		const input = {
			...binding,
			sceneId,
			fromLineId,
			toLineId,
			baseRevision,
			scenes,
		}
		try {
			if (command === 'dismiss') {
				await window.novelive.call('direction.dismissArt', binding).promise
				if (live.current) onDismiss()
				return
			}
			await flush()
			if (!live.current) return
			if (command === 'arrange') {
				const next = await window.novelive.call('direction.arrangeArt', input)
					.promise
				if (live.current) {
					setConflict(false)
					onUpdate(next, selected)
				}
				return
			}
			setAction('draw')
			const authorization = imageAuthorization(items)
			const { assetIds } = authorization
			const plan = await drawImages({ ...input, ...authorization }, selected)
			if (live.current && plan) {
				finish(plan, assetIds)
				compare(
					plan.art.targets.find(
						(item) =>
							assetIds.includes(item.assetId) &&
							item.status === 'ready' &&
							!item.message,
					)?.assetId,
				)
			}
		} catch (cause) {
			if (!live.current) return
			const code =
				typeof cause === 'object' && cause && 'code' in cause
					? cause.code
					: undefined
			if (code === 'conflict' || code === 'proposal_conflict') setConflict(true)
			if (code !== 'cancelled') report(humanizeError(code ?? cause).message)
			if (command === 'draw') {
				try {
					const { plans } = await window.novelive.call('direction.openArt', {
						workId,
						chapterId,
					}).promise
					const plan = plans.find((item) => item.art.planId === planId)
					if (live.current && plan) finish(plan, [])
				} catch (readError) {
					if (live.current) report(humanizeError(readError).message)
				}
			}
		} finally {
			pending.current = false
			if (live.current) {
				setProgress(undefined)
				setAction(undefined)
			}
		}
	}

	const stop = stopDrawing(planId)
	const controls = drawing ? (
		<>
			<StatusWord>{t('可以先去改别处，画好的图会保留。')}</StatusWord>
			{stop && (
				<Button size="sm" onClick={stop}>
					{t('停止')}
				</Button>
			)}
		</>
	) : rearrange ? (
		<Button
			variant="primary"
			disabled={locked}
			onClick={() => void run('arrange')}
		>
			{t('重新安排')}
		</Button>
	) : missing.length ? (
		<Button
			variant="primary"
			disabled={locked}
			onClick={() => confirm(missing)}
		>
			{t('画新图 · {{images}} 张', { images: missing.length })}
		</Button>
	) : failed.length > 1 && failed.length === targets.length ? (
		<Button variant="primary" disabled={locked} onClick={() => confirm(failed)}>
			{t('重试 {{images}} 张', { images: failed.length })}
		</Button>
	) : null

	return (
		<section data-testid="direction-art" className={s.stack}>
			<SectionLabel>
				{ready.length === targets.length ? t('新图') : t('需要画新图')}
			</SectionLabel>
			{rearrange && (
				<StatusWord tone="warning">
					{t('台词或素材已改动，新图还在。重新安排不会重画。')}
				</StatusWord>
			)}
			{error && (
				<div role="alert">
					<StatusWord tone="danger">{error}</StatusWord>
				</div>
			)}
			{poll.error && <Reload error={poll.error} reload={poll.reload} />}
			{drawing && (
				<div role="status" className={s.stack}>
					<span className="tabular-nums">
						{t('已画好 {{count}} / {{total}} 张', {
							count: ready.length,
							total: drawingCount,
						})}
					</span>
					<ProgressMeter value={ready.length} max={drawingCount} size="sm" />
				</div>
			)}
			{!drawing && failed.length > 0 && (
				<StatusWord tone="warning">
					{t('画好 {{count}} 张，{{failed}} 张没画成', {
						count: ready.length,
						failed: failed.length,
					})}
				</StatusWord>
			)}
			{needArt.map((need) => {
				const id = need.assetId
				const item = targets.find((target) => target.assetId === id)
				if (!item) return null
				const original = reference(registry, need)
				const active = chosen(id)
				const showing = comparingNow && comparing === id
				const canSelect = selectable(item) && !locked && !rearrange
				const stripAspect = aspect(need) === 'scene' ? 'scene' : 'cast'
				const linked = groups.flatMap((group, index) =>
					group.artId === id ? [index] : [],
				)
				const numbers = need.lineIds.map(lineNumber).filter((n) => n > 0)
				return (
					<section key={id} className={s.item} data-art-status={item.status}>
						<div className={s.artActions}>
							<Checkbox
								checked={active && selectable(item)}
								label={`${kind[need.kind]} · ${need.name}`}
								onChange={(checked) => choose(id, checked)}
								disabled={!canSelect}
							/>
							<StatusWord tone={selectable(item) ? 'neutral' : 'warning'}>
								{status[item.status]}
							</StatusWord>
						</div>
						<div className={s.artActions}>
							{original ? (
								<ZoomTile
									variant="strip"
									stripAspect={stripAspect}
									fit="contain"
									src={original}
									alt={t('现有图')}
								/>
							) : (
								<span className={s.meta}>{t('还没有这样的图')}</span>
							)}
							{item.cachePath && (
								<ZoomTile
									variant="strip"
									stripAspect={stripAspect}
									fit="contain"
									src={assetUrl(item.cachePath)}
									alt={t('新图')}
									onClick={() => compare(id)}
								/>
							)}
							<PictureDescription
								text={need.description}
								drawn={!!item.cachePath}
							/>
						</div>
						{numbers.length > 0 && (
							<span className={s.meta}>
								{t('用在第 {{lines}} 行', { lines: numbers.join(t('、')) })}
							</span>
						)}
						<span>{need.reason}</span>
						{linked.map((index) => (
							<div key={index} className={s.stack}>
								{linked.length > 1 ? (
									<Checkbox
										label={groups[index].reason}
										checked={selected.includes(index) && selectable(item)}
										disabled={!canSelect}
										onChange={(checked) =>
											onSelect(
												checked
													? [...selected, index].sort((a, b) => a - b)
													: selected.filter((n) => n !== index),
											)
										}
									/>
								) : (
									<span className={s.meta}>
										{t('画好后：{{change}}', { change: groups[index].reason })}
									</span>
								)}
								{renderDetails(groups[index])}
							</div>
						))}
						{needsVerification(item) && (
							<StatusWord tone="warning">
								{item.message === 'redraw_unknown'
									? t(
											'重画结果待核实，可能已计费。仍可采用上一张图。重试前请向供应商核实。',
										)
									: t(
											'没收到图片，可能已计费。请先向供应商核实，不会自动重发。',
										)}
							</StatusWord>
						)}
						{item.message === 'insufficient_balance' && (
							<StatusWord tone="warning">
								{t('额度不足，请充值或在设置里更换图片模型。')}
							</StatusWord>
						)}
						{item.message === 'redraw_failed' && (
							<StatusWord tone="warning">
								{t('重画未成功，已保留上一张图。')}
							</StatusWord>
						)}
						<div className={s.artActions}>
							{item.cachePath && (
								<Button
									size="sm"
									onClick={() => compare(showing ? undefined : id)}
								>
									{showing ? t('返回台词') : t('对照新图')}
								</Button>
							)}
							{showing && !original && (
								<Button
									size="sm"
									disabled={!canSelect || !active}
									onClick={() => choose(id, false)}
								>
									{t('不用这张')}
								</Button>
							)}
							{!rearrange && !drawing && item.status !== 'missing' && (
								<Button
									size="sm"
									variant="ghost"
									disabled={locked}
									onClick={() => confirm([item])}
								>
									{needsVerification(item)
										? t('核实后重试')
										: item.status === 'failed'
											? t('重试这张')
											: t('重画这张')}
								</Button>
							)}
						</div>
					</section>
				)
			})}
			{!drawing && (
				<Button
					size="sm"
					variant="ghost"
					disabled={locked}
					onClick={() => confirm('dismiss')}
				>
					{t('放弃这批新图')}
				</Button>
			)}
			{footer && controls && createPortal(controls, footer)}
			{current &&
				candidate &&
				compareHost &&
				createPortal(
					<CandidateCompare
						testId="direction-art-compare"
						layout="grid"
						fitPair
						items={[
							{
								id: current.assetId,
								label: current.name,
								aspect: aspect(current),
								options: [
									...(base
										? [
												{
													id: 'current',
													label: t('保留现有演出'),
													src: base,
													isCurrent: true,
												},
											]
										: []),
									{
										id: 'candidate',
										label: t('新图'),
										src: assetUrl(candidate),
									},
								],
								selectedOptionId: chosen(current.assetId)
									? 'candidate'
									: base
										? 'current'
										: null,
							},
						]}
						onSelect={(id, choice) => {
							if (
								!locked &&
								!rearrange &&
								ready.some((target) => target.assetId === id) &&
								chosen(id) !== (choice === 'candidate')
							)
								choose(id, choice === 'candidate')
						}}
					/>,
					compareHost,
				)}
			{order === 'dismiss' ? (
				<ConfirmDialog
					open
					danger
					title={t('放弃这批新图？')}
					message={t(
						'将移除这批候选图和对应的演出提案，不会改动草稿或现有图。',
					)}
					confirmLabel={t('确认放弃')}
					onCancel={() => confirm(undefined)}
					onConfirm={() => void run('dismiss')}
				/>
			) : (
				order && (
					<ConfirmDialog
						open
						title={t('确认新画 {{images}} 张图？', { images: order.length })}
						message={
							<>
								{t('新画：{{names}}。', {
									names: needArt
										.filter((need) =>
											order.some((item) => item.assetId === need.assetId),
										)
										.map((need) => need.name)
										.join(t('、')),
								})}
								{order.some(needsVerification) &&
									t('上次请求可能已计费。确认重试可能重复计费。')}
								{order.some((item) => item.cachePath) && (
									<>
										{t('这次会按相同的画面描述重画。')}
										{t('画好后会替换上一张候选图，不影响正式图。')}
									</>
								)}
								{t(
									'将请求图片模型 {{images}} 次，画好后由你决定是否采用。失败不会自动重发，费用以供应商为准。',
									{ images: order.length },
								)}
							</>
						}
						confirmLabel={t('确认绘制')}
						onCancel={() => confirm(undefined)}
						onConfirm={() => void run('draw', order)}
					/>
				)
			)}
		</section>
	)
}
