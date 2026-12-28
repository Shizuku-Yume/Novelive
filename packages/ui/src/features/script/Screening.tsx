import type {
	CommandInput,
	CommandOutput,
	ScreeningFinding,
} from '@novelive/creator/contract'
import { ChevronDown, ChevronLeft, ChevronUp, Play } from 'lucide-react'
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { useTranslation } from 'react-i18next'
import { humanizeError } from '../../format/errors'
import {
	Button,
	Checkbox,
	Collapse,
	Details,
	IconButton,
	SectionLabel,
	SegmentedTabs,
	StageSurface,
	Tile,
} from '../../kit'
import { call } from '../source'
import type { Scene } from './document'
import s from './Screening.module.css'
import { type Frame, screeningFrames } from './screening-frames'
import { swapEntrance } from './screening-gaze'
import {
	type AnchoredFinding,
	findingId,
	priority,
	resolveFinding,
} from './screening-queue'
import type {
	ScreeningProps as Props,
	ScreeningQueue,
} from './useScreeningQueue'

type Result = CommandOutput<'screening.check'>
type Span = NonNullable<CommandInput<'screening.check'>['range']>

export function Screening({ queue }: { queue: ScreeningQueue }) {
	const {
		props,
		scope,
		focus,
		current,
		ordered,
		positions,
		session,
		checked,
		selection,
		ignored,
	} = queue
	const { editor, scenes } = props
	const { t } = useTranslation('script')
	const [monitor, showMonitor] = useState(false)
	const top = useRef<HTMLElement>(null)
	const original = session?.items[session.index]
	useLayoutEffect(() => {
		if (original) top.current?.focus()
	}, [original])
	const labels = {
		away: t('说话人不在场，可能是画外音'),
		gaze: t('两人交谈时背对彼此'),
		flat: t('多句沿用常态表情'),
		idle: t('上场人物仍在场'),
		mute: t('人物在场但没有台词'),
		reverted: t('开场换回了旧造型'),
		costume: t('换表情时也换了衣服'),
		covered: t('插图可能遮住了新画面'),
		placeholder: t('需要核对的代用图'),
		dark: t('黑场，可能是有意留白'),
		transition: t('淡入淡出的黑场衔接'),
		expression: t('表情可能还没显示就已切换'),
		lingering: t('核对退场时机'),
		reaction: t('表情在下一句才切换'),
		continuity: t('对照切换前后的持物、衣着与神情'),
		pause: t('停顿，可能是有意留白'),
		replay: t('这段台词或旁白可能重复了'),
		sample: t('抽看台词与情绪衔接'),
	}
	const location = (span: Span, numbered = false) => {
		const scene = positions.get(span.sceneId)
		if (!scene) return ''
		const start = scene.lines.get(span.from)
		const end = scene.lines.get(span.through)
		return [
			numbered && t('第 {{n}} 场', { n: scene.number }),
			scene.title,
			t('第 {{n}} 行', { n: start === end ? start : `${start}–${end}` }),
		]
			.filter(Boolean)
			.join(' · ')
	}
	const locations = (f: ScreeningFinding) =>
		f.earlier ? (
			<>
				<span className={s.note}>
					{t('前一处：{{location}}', { location: location(f.earlier, true) })}
				</span>
				<span className={s.note}>
					{t('后一处：{{location}}', { location: location(f, true) })}
				</span>
			</>
		) : (
			<span className={s.note}>{location(f, scope === 'chapter')}</span>
		)
	const subject = (f: ScreeningFinding) =>
		f.subject
			? (editor.speakerNames[f.subject] ?? props.assetName(f.subject))
			: ''
	const describe = (f: ScreeningFinding) => {
		if (f.kind === 'state')
			return t('需要处理 · 画面未变：{{change}}', { change: f.subject })
		if (f.kind === 'unfocused')
			return t('不易辨认{{name}}的声音来自哪里', { name: f.subject })
		if (f.kind === 'misattributed') {
			if (f.narration === 'early')
				return t('需要处理 · 旁白介绍的人物提前入画了')
			if (f.narration === 'other')
				return t('需要处理 · 旁白在介绍人物，镜头却对着另一个人')
			const names = f.visibleNames?.join(t('、'))
			return f.entrant
				? t('需要处理 · {{name}}登场，画面中却是{{names}}', {
						name: f.subject,
						names,
					})
				: t('需要处理 · {{name}}在说话，画面中却是{{names}}', {
						name: f.subject,
						names,
					})
		}
		const label =
			f.probe === 'setting'
				? t('抽看地点与时段')
				: f.probe === 'action'
					? t('抽看动作与道具')
					: labels[f.kind]
		if (f.comparison)
			return [
				label,
				...f.comparison.actors.map((id) => editor.speakerNames[id]),
			]
				.filter(Boolean)
				.join(' · ')
		if (f.gaze)
			return [
				label,
				editor.speakerNames[f.gaze.left],
				editor.speakerNames[f.gaze.right],
			].join(' · ')
		return [label, subject(f)].filter(Boolean).join(' · ')
	}
	function play(f: ScreeningFinding) {
		if (f.gaze)
			return props.onPlay(f.sceneId, f.from, {
				sceneId: f.sceneId,
				lineId: f.through,
			})
		const first = f.context[0]
		const { sceneId, lineId } = f.context[f.context.length - 1]
		props.onPlay(first.sceneId, first.lineId, { sceneId, lineId })
	}
	const report = current?.value
	const resolve = (item: AnchoredFinding) =>
		resolveFinding(
			item,
			report?.findings ?? [],
			positions.get(item.sceneId)?.lines,
		)
	const result = original && report && resolve(original)
	const active = result?.finding
	const adopted = session?.adopted.some(
		({ index, depth, draft }) =>
			index === session.index &&
			(depth === props.undoStack.length ? scenes : props.undoStack[depth]) ===
				draft,
	)
	const disabled = props.busy || props.stale
	function propose(item: ScreeningFinding, extra?: string) {
		props.onStop()
		props.onPropose(
			item.sceneId,
			item.from,
			item.through,
			[location(item, true), describe(item), extra].filter(Boolean).join('\n'),
		)
	}
	function open(next: NonNullable<ScreeningQueue['session']>) {
		showMonitor(false)
		props.onStop()
		const item = next.items[next.index]
		const id = findingId(item)
		const live = resolve(item).finding
		if (
			live &&
			!ignored.includes(live.key) &&
			next.batch &&
			!next.asked.has(id) &&
			!disabled
		) {
			queue.setSession({ ...next, asked: new Set(next.asked).add(id) })
			propose(live)
			return
		}
		queue.setSession(next)
		if (!live) return
		if (priority(live) === 'required') props.onSelect(live.sceneId, live.from)
		else play(live)
	}
	function start(index: number, batch = false) {
		open({
			items: batch ? checked : ordered,
			index,
			batch,
			asked: new Set(),
			adopted: [],
		})
	}
	function move(offset: number) {
		if (!session) return
		const index = session.index + offset
		if (index === session.items.length) queue.back()
		else open({ ...session, index })
	}
	function skip(item: ScreeningFinding) {
		queue.ignore([...ignored, item.key])
		move(1)
	}
	const rows = (group: 'required' | 'possible' | 'sample') =>
		ordered.map((item, index) => {
			if (priority(item) !== group) return null
			const id = findingId(item)
			const title = describe(item)
			return (
				<div className={s.finding} key={id}>
					<Checkbox
						label={
							<span className={s.accessible}>
								{location(item, true)} · {title}
							</span>
						}
						checked={selection.has(id)}
						onChange={(on) => {
							const ids = new Set(selection)
							if (on) ids.add(id)
							else ids.delete(id)
							queue.select(ids)
						}}
					/>
					<Button
						variant="unstyled"
						data-testid={`screening-${item.kind}`}
						className={s.finding}
						onClick={() => start(index)}
					>
						<span>{title}</span>
						{locations(item)}
					</Button>
				</div>
			)
		})
	const has = (group: 'required' | 'possible' | 'sample') =>
		ordered.some((item) => priority(item) === group)
	return (
		<section
			ref={top}
			tabIndex={-1}
			data-testid="screening"
			className={s.stack}
		>
			{session ? (
				<div className={s.reviewActions}>
					<IconButton
						icon={ChevronLeft}
						size="sm"
						label={t('全部线索')}
						onClick={queue.back}
					/>
					<span className="tabular-nums" role="status">
						{t('第 {{n}} / {{total}} 处', {
							n: session.index + 1,
							total: session.items.length,
						})}
					</span>
					<Button
						size="sm"
						variant="ghost"
						disabled={!session.index || !report || props.busy}
						onClick={() => move(-1)}
					>
						{t('上一处')}
					</Button>
					<Button
						size="sm"
						variant={adopted ? 'primary' : 'ghost'}
						disabled={!report || props.busy}
						onClick={() => move(1)}
					>
						{session.index + 1 === session.items.length
							? t('返回列表')
							: t('下一处')}
					</Button>
				</div>
			) : (
				<>
					<SegmentedTabs
						ariaLabel={t('检查范围')}
						size="sm"
						fullWidth
						value={scope}
						items={[
							{ label: t('本场'), value: 'scene' },
							{ label: t('本章'), value: 'chapter' },
						]}
						onChange={queue.refresh}
					/>
					<div className={s.reviewActions}>
						<SectionLabel>
							{scope === 'chapter'
								? editor.chapter.title
								: scenes.find((a) => a.sceneId === focus)?.title}
						</SectionLabel>
						<Button
							size="sm"
							variant="ghost"
							onClick={() => queue.refresh(scope)}
						>
							{t('重新检查')}
						</Button>
					</div>
				</>
			)}
			{adopted && (
				<p role="status">{t('已放进草稿。点右上角「应用修改」后生效。')}</p>
			)}
			{!current ? (
				<p role="status">{t('正在检查舞台状态与重复段落')}</p>
			) : current.error ? (
				<>
					<p role="alert">
						{t('未检查')} · {current.error}
					</p>
					{session && (
						<Button size="sm" onClick={queue.retry}>
							{t('重新检查')}
						</Button>
					)}
				</>
			) : (
				report &&
				(session && original ? (
					<>
						{result?.status === 'missing' ? (
							<p role="alert">
								{t('原来的台词已移除或调换顺序，请重新检查。')}
							</p>
						) : (
							<>
								<strong>{describe(active ?? original)}</strong>
								{locations(active ?? original)}
								{result?.status === 'changed' ? (
									<p role="alert">{t('问题范围已变化，请返回列表查看。')}</p>
								) : adopted && original.kind === 'sample' ? (
									<p role="status">{t('已复查，请重播确认画面。')}</p>
								) : !active ? (
									<p role="status">{t('这处改好了')}</p>
								) : (
									adopted && <p role="status">{t('这处还没改好')}</p>
								)}
								{!active && (
									<Button
										size="sm"
										icon={Play}
										onClick={() =>
											props.onPlay(original.sceneId, original.from, {
												sceneId: original.sceneId,
												lineId: original.through,
											})
										}
									>
										{t('重播')}
									</Button>
								)}
							</>
						)}
						{active && (
							<>
								{active.gaze?.swap ? (
									<GazeCompare
										{...props}
										key={`compare-${active.key}`}
										finding={active}
										request={queue.request}
										onAdopt={queue.adopted}
									/>
								) : (
									<Button size="sm" icon={Play} onClick={() => play(active)}>
										{active.gaze ? t('现在') : t('从前一句播放')}
									</Button>
								)}
								<Evidence
									{...props}
									scenes={
										active.gaze?.swap && props.replay
											? props.replay.scenes
											: scenes
									}
									key={
										active.gaze?.swap &&
										props.replay &&
										props.replay.scenes !== scenes
											? `swap-${active.key}`
											: active.key
									}
									finding={active}
									model={report.model}
									monitor={monitor}
									showMonitor={showMonitor}
									onKeep={
										ignored.includes(active.key)
											? undefined
											: () => skip(active)
									}
									ask={(extra) => propose(active, extra)}
									adopted={!!adopted}
								/>
							</>
						)}
					</>
				) : (
					<>
						<p className={s.note}>
							{report.checked
								? t('已核对舞台状态与重复段落 · {{n}} 句', {
										n: report.checked,
									})
								: t('未检查')}
						</p>
						{!report.model && (
							<p className={s.note}>{t('没有可用的视觉模型，画面未检查。')}</p>
						)}
						{checked.length > 0 && (
							<div className={s.reviewActions}>
								<Button
									variant="primary"
									disabled={disabled}
									onClick={() => start(0, true)}
								>
									{t('请导演改 · {{n}} 处', { n: checked.length })}
								</Button>
								<Button
									size="sm"
									variant="ghost"
									onClick={() => queue.select(new Set())}
								>
									{t('取消勾选')}
								</Button>
							</div>
						)}
						{has('required') && (
							<>
								<SectionLabel>{t('需要处理')}</SectionLabel>
								{rows('required')}
							</>
						)}
						{has('possible') && (
							<>
								<SectionLabel>{t('可能有问题')}</SectionLabel>
								{rows('possible')}
							</>
						)}
						{!has('required') && !has('possible') && report.checked > 0 && (
							<p>{t('没有待核对的线索')}</p>
						)}
						{has('sample') && (
							<Details summary={t('抽看')} size="compact">
								{rows('sample')}
							</Details>
						)}
						{ordered.length < report.findings.length && (
							<Button
								size="sm"
								variant="ghost"
								onClick={() => {
									const keys = new Set(report.findings.map((f) => f.key))
									queue.ignore(ignored.filter((key) => !keys.has(key)))
								}}
							>
								{t('恢复已保留的线索')}
							</Button>
						)}
					</>
				))
			)}
		</section>
	)
}

function GazeCompare({
	scenes,
	finding,
	request,
	onPlay,
	onAdopt,
	update,
	replay,
	stale,
	busy,
}: Props & {
	finding: ScreeningFinding
	request: () => CommandInput<'screening.check'>
	onAdopt: (draft: Scene[]) => void
}) {
	const { t } = useTranslation('script')
	const changed = useMemo(
		() => swapEntrance(scenes, finding),
		[scenes, finding],
	)
	const [checking, setChecking] = useState(false)
	const [error, setError] = useState<string>()
	const pending = useRef<AbortController | undefined>(undefined)
	useLayoutEffect(() => {
		if (stale || busy || !changed || replay?.scenes !== changed) return
		return () => pending.current?.abort()
	}, [changed, stale, busy, replay])
	const outdated = t('要求、选段或草稿已变化，请重新预览。')
	async function adopt(next: Scene[]) {
		const controller = new AbortController()
		pending.current = controller
		setError(undefined)
		setChecking(true)
		try {
			const result = await call('screening.check', request())
			if (controller.signal.aborted) return
			if (
				result.findings.some(
					(item) => item.key === finding.key && item.gaze?.swap,
				)
			) {
				onAdopt(next)
				update(next)
			} else setError(t('立绘或朝向已变化，请重新检查。'))
		} catch (cause) {
			if (!controller.signal.aborted) setError(humanizeError(cause).message)
		} finally {
			setChecking(false)
		}
	}
	const { sceneId, from, through } = finding
	const version = (source: Scene[], label: string) => (
		<Button
			size="sm"
			icon={Play}
			variant={replay?.scenes === source ? 'secondary' : 'ghost'}
			aria-pressed={replay?.scenes === source}
			disabled={checking || busy}
			onClick={() =>
				onPlay(sceneId, from, { sceneId, lineId: through }, source)
			}
		>
			{label}
		</Button>
	)
	return (
		<>
			<div className={s.reviewActions}>
				{version(scenes, t('现在'))}
				{changed && version(changed, t('互换站位'))}
			</div>
			<div className={s.reviewActions}>
				{changed && (
					<Button
						size="sm"
						loading={checking}
						disabled={stale || busy || replay?.scenes !== changed}
						onClick={() => adopt(changed)}
					>
						{t('采用到草稿')}
					</Button>
				)}
			</div>
			{(stale || !changed || error) && (
				<p role="alert">
					{stale
						? t('正式稿已变化，请重新打开本章再调整演出。')
						: (error ?? outdated)}
				</p>
			)}
		</>
	)
}

function Evidence({
	editor,
	scenes,
	assetName,
	stageHost,
	finding,
	model,
	onKeep,
	onEdit,
	ask,
	adopted,
	monitor,
	showMonitor,
	stale,
	busy: editing,
}: Props & {
	finding: ScreeningFinding
	model: Result['model']
	onKeep?: () => void
	ask: (extra: string) => void
	adopted: boolean
	monitor: boolean
	showMonitor: (open: boolean) => void
}) {
	const { t, i18n } = useTranslation('script')
	const host = useRef<HTMLDivElement>(null)
	const [busy, setBusy] = useState<'capture' | 'review'>()
	const [frames, setFrames] = useState<Frame[]>([])
	const [selected, select] = useState<Frame[]>([])
	const [result, setResult] = useState<CommandOutput<'screening.review'>>()
	const [error, setError] = useState<string>()
	const outcome = useRef<HTMLDivElement>(null)
	useEffect(() => {
		if (result || error) outcome.current?.scrollIntoView({ block: 'nearest' })
	}, [result, error])
	const { sceneId, from, through } = finding
	const { tail, probe } = finding
	const alternatives =
		probe === 'setting'
			? editor.registry.entries
					.filter(
						(entry) =>
							(entry.type === 'location' || entry.type === 'variant') &&
							entry.status === 'drawn' &&
							!entry.path.startsWith('editor/unavailable/') &&
							entry.id !== finding.subject &&
							entry.id.split('/')[0] === finding.subject.split('/')[0],
					)
					.map((entry) => assetName(entry.id))
			: []
	const advice = tail
		? t(
				'此后仍在{{slot}}停留 {{n}} 句。若已离场，在下一句前撤下此人；若仍在听，保留原演出。',
				{
					slot: { left: t('左侧'), center: t('中央'), right: t('右侧') }[
						tail.slot
					],
					n: tail.beats,
				},
			)
		: finding.comparison
			? finding.comparison.source === 'cg'
				? t(
						'对照插图与相邻画面。若同一人的衣着、持物或神情无故改变，让后一张接续前一张；有意变化可保留。',
					)
				: t('对照换姿势前后的手边和嘴边。若没有放下物件，换用保留物件的姿势。')
			: finding.kind === 'reaction'
				? t('若旁白中已经有这个表情，把下一句的表情提前到本句，不换造型。')
				: probe === 'setting'
					? t(
							'对照本句的地点和时段。若光线不符，优先换用同一地点已有的合适背景。',
						)
					: probe === 'action'
						? t(
								'先调整站位或撤下挡住动作的人物。若现有画面无法表现关键动作和道具，只为本句申请剧情插图。',
							)
						: undefined
	const scene = scenes.find((a) => a.sceneId === sceneId)
	const source = editor.chapter.paragraphs.filter(
		(p) => scene?.sourceIds.includes(p.id) && p.text,
	)
	const changes: Record<string, string> = {
		bg: t('换景'),
		show: t('登场'),
		hide: t('退场'),
		face: t('表情'),
		costume: t('换装'),
		cg: t('插图'),
		fg: t('前景'),
		move: t('移动'),
		shake: t('震动'),
		zoom: t('缩放'),
		camera: t('运镜'),
		particle: t('粒子'),
		filter: t('滤镜'),
		mask: t('遮罩'),
	}
	const phase = {
		before: t('切换前'),
		during: t('切换中'),
		after: t('本句完成'),
		next: t('后一句'),
	}
	const label = (frame: Frame) =>
		frame.phase === 'wait'
			? t('停顿 {{n}}', { n: frame.ordinal })
			: phase[frame.phase]
	const tooMany = selected.length > 6
	const compareToFirst = finding.comparison
		? selected.findIndex((frame) => frame.phase === 'after') + 1
		: undefined
	const missingPair =
		compareToFirst !== undefined &&
		(!compareToFirst || selected[0]?.phase !== 'before')
	const portal = stageHost.current?.parentElement
	useEffect(() => {
		if (busy !== 'capture' || !host.current) return
		const controller = new AbortController()
		void screeningFrames(
			host.current,
			editor,
			scenes,
			finding,
			controller.signal,
		).then(
			(value) => {
				if (controller.signal.aborted) return
				setFrames(value)
				select(value)
				setBusy(undefined)
			},
			() => {
				if (!controller.signal.aborted) {
					setError(t('取帧失败，画面未检查。'))
					setBusy(undefined)
				}
			},
		)
		return () => controller.abort()
	}, [busy, editor, scenes, finding, t])
	async function review() {
		if (!model) return
		setError(undefined)
		setBusy('review')
		setResult(undefined)
		try {
			const { workId, chapterId } = editor.chapter
			setResult(
				await call('screening.review', {
					workId,
					chapterId,
					binding: model.binding,
					compareToFirst,
					language: i18n.language,
					frames: selected.map((frame) => ({
						png: frame.png,
						dialogue: frame.dialogue,
						phase: label(frame),
					})),
				}),
			)
		} catch (cause) {
			setError(`${t('画面未检查')} · ${humanizeError(cause).message}`)
		} finally {
			setBusy(undefined)
		}
	}
	return (
		<>
			{finding.context.map((e) => (
				<div
					className={s.line}
					data-current={e.lineId === from && e.sceneId === sceneId}
					key={e.sceneId + e.lineId}
				>
					<div className={s.note}>
						{[
							t('第 {{n}} 行', { n: e.number }),
							...new Set(e.changes.map((name) => changes[name])),
						].join(' · ')}
					</div>
					{e.speaker && <strong>{e.speaker} </strong>}
					{e.text}
				</div>
			))}
			{finding.gaze && !finding.gaze.swap && (
				<p className={s.note}>
					{t(
						'这段涉及其他调度，请逐句核对站位和退场。若是刻意背对，可保留原演出。',
					)}
				</p>
			)}
			{advice && <p className={s.note}>{advice}</p>}
			{alternatives.length > 0 && (
				<p className={s.note}>{[t('背景'), ...alternatives].join(' · ')}</p>
			)}
			{source.length > 0 && (
				<Details summary={t('本场原文')} size="compact">
					{source.map((p) => (
						<p key={p.id}>{p.text}</p>
					))}
				</Details>
			)}
			<div className={s.reviewActions}>
				<Button
					size="sm"
					variant={adopted ? 'secondary' : 'primary'}
					disabled={stale || editing || !!busy}
					onClick={() =>
						ask(
							result?.issues
								.map((issue) => {
									const frame = selected[issue.frame - 1]
									return [label(frame), frame.dialogue, issue.suggestion]
										.filter(Boolean)
										.join(' · ')
								})
								.join('\n') ||
								advice ||
								'',
						)
					}
				>
					{t('请导演改')}
				</Button>
				<Button
					size="sm"
					disabled={stale || editing || !!busy}
					onClick={() => onEdit(sceneId, from, through, '')}
				>
					{t('自己调整')}
				</Button>
				{onKeep && (
					<Button
						size="sm"
						variant="ghost"
						disabled={editing || !!busy}
						onClick={onKeep}
					>
						{t('没问题，下一处')}
					</Button>
				)}
			</div>
			<Button
				variant="ghost"
				size="sm"
				icon={monitor ? ChevronUp : ChevronDown}
				aria-expanded={monitor}
				onClick={() => showMonitor(!monitor)}
			>
				{t('请美术监修看画面')}
			</Button>
			<Collapse open={monitor}>
				<div className={s.stack}>
					{busy === 'capture' &&
						portal &&
						createPortal(
							<div
								className={s.captureLayer}
								onClickCapture={(event) => {
									if (event.isTrusted) event.stopPropagation()
								}}
							>
								<StageSurface
									ref={host}
									data-contained=""
									data-testid="screening-stage"
								/>
							</div>,
							portal,
						)}
					{window.novelive.host.captureStage && portal ? (
						<Button
							size="sm"
							loading={busy === 'capture'}
							disabled={!!busy}
							onClick={() => {
								setError(undefined)
								setFrames([])
								select([])
								setResult(undefined)
								setBusy('capture')
							}}
						>
							{t('在舞台取帧')}
						</Button>
					) : (
						<p className={s.note}>{t('无法取帧，画面未检查。')}</p>
					)}
					{busy === 'capture' && (
						<Button
							variant="ghost"
							size="sm"
							onClick={() => setBusy(undefined)}
						>
							{t('取消取帧')}
						</Button>
					)}
					{error && (
						<div ref={outcome} className={s.outcome} role="alert">
							{error}
						</div>
					)}
					{frames.length > 0 && (
						<>
							<div className={s.frames}>
								{frames.map((frame) => (
									<div
										key={frame.ordinal}
										className={s.frameChoice}
										data-testid={`frame-${frame.phase}`}
									>
										<Tile
											variant="strip"
											stripAspect="scene"
											fit="contain"
											src={frame.png}
											alt={label(frame)}
											selected={selected.includes(frame)}
										/>
										{model ? (
											<Checkbox
												checked={selected.includes(frame)}
												disabled={!!busy}
												label={label(frame)}
												onChange={(checked) => {
													setResult(undefined)
													select(
														frames.filter((f) =>
															f === frame ? checked : selected.includes(f),
														),
													)
												}}
											/>
										) : (
											<span>{label(frame)}</span>
										)}
									</div>
								))}
							</div>
							{model && (
								<>
									<p className={s.note}>
										{t(
											'仅向 {{model}} 发送勾选的 {{n}} 张画面及对应台词，会使用模型额度。',
											{ model: model.name, n: selected.length },
										)}
									</p>
									{missingPair && (
										<p role="alert">
											{t('请同时勾选「切换前」和「本句完成」以便对照。')}
										</p>
									)}
									{tooMany && (
										<p role="alert">
											{t('最多选择 6 张画面，请取消部分勾选。')}
										</p>
									)}
									<Button
										size="sm"
										disabled={
											!!busy || !selected.length || tooMany || missingPair
										}
										loading={busy === 'review'}
										onClick={review}
									>
										{t('发送给美术监修')}
									</Button>
								</>
							)}
							{result && (
								<div
									ref={outcome}
									className={s.outcome}
									data-testid="screening-opinion"
									role="status"
								>
									{result.issues.length ? (
										result.issues.map((issue) => (
											<div key={issue.frame + issue.seen} className={s.line}>
												<strong>{label(selected[issue.frame - 1])}</strong>
												<p>{issue.seen}</p>
												<p>{issue.reason}</p>
												<p>{issue.suggestion}</p>
											</div>
										))
									) : (
										<p>{t('所选画面看过未发现问题')}</p>
									)}
								</div>
							)}
						</>
					)}
				</div>
			</Collapse>
		</>
	)
}
