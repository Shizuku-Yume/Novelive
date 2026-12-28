import type {
	CommandInput,
	DirectionGroup,
	DirectionOp,
	DirectionProposal,
	DirectionRequest,
} from '@novelive/creator/contract'
import type { StageSnapshot } from '@novelive/format/playback'
import { ChevronLeft, MessageCircle, Play } from 'lucide-react'
import {
	type RefObject,
	useCallback,
	useLayoutEffect,
	useMemo,
	useRef,
	useState,
} from 'react'
import { useTranslation } from 'react-i18next'
import { humanizeError } from '../../format/errors'
import {
	Button,
	Checkbox,
	Details,
	ErrorNotice,
	IconButton,
	Pane,
	ScrollArea,
	SectionLabel,
	SegmentedTabs,
	Textarea,
} from '../../kit'
import { stageCaptureRect } from '../playback'
import { resumeSelection } from './artSelection'
import s from './Direction.module.css'
import { DirectionArt, ResumeArt } from './DirectionArt'
import { useDirectionLabels } from './DirectionLabels'
import {
	type Editor,
	encode,
	type Line,
	plain,
	readScene,
	type Scene,
} from './document'
import type { Replay } from './Preview'
import { Screening } from './Screening'
import { StageEdit } from './StageEdit'
import type { OpenPlan } from './useArtPlans'
import { useScreeningQueue } from './useScreeningQueue'

export type DirectionSelection = {
	sceneId: string
	fromLineId: string
	toLineId: string
	instruction?: string
	target?: string
}
type Props = {
	editor: Editor
	workId: string
	scenes: Scene[]
	scene: Scene
	lineId?: string
	selection?: DirectionSelection
	undoStack: Scene[][]
	chapterScope: boolean
	onProposing: (proposing: boolean) => void
	compareHost: HTMLDivElement | null
	onComparing: (close?: () => void) => void
	adoptArt: (
		input: CommandInput<'direction.adoptArt'>,
	) => Promise<{ scenes: Scene[]; pendingMaterialization: boolean }>
	flush: () => Promise<void>
	stageHost: RefObject<HTMLDivElement | null>
	snapshot?: StageSnapshot
	replay?: Replay
	onPlay: (request?: Replay) => void
	onSelect: (
		sceneId: string,
		fromLineId: string,
		toLineId?: string,
		instruction?: string,
	) => void
	baseRevision: number
	stale: boolean
	busy: boolean
	update: (next: Scene[]) => void
	discuss: (
		scene: Scene,
		lines: Line[],
		context: string,
		frame?: string,
	) => void
}
type Review = {
	proposal: DirectionProposal
	selected: number[]
	resuming?: string[]
	request: DirectionRequest
	scene: Scene
	lines: Line[]
	changed?: Scene[]
	registry?: Editor['registry']
	stale?: boolean
}

function picked({ proposal, selected }: Review) {
	return proposal.groups.filter((_, index) => selected.includes(index))
}
function ready(proposal: DirectionProposal, group: DirectionGroup) {
	return (
		!group.artId ||
		proposal.art?.targets.some(
			(target) => target.assetId === group.artId && target.status === 'ready',
		)
	)
}
function initialSelection(proposal: DirectionProposal) {
	return proposal.groups.flatMap((group, index) => {
		const target = proposal.art?.targets.find(
			(target) => target.assetId === group.artId,
		)
		return target && ['failed', 'unknown', 'changed'].includes(target.status)
			? []
			: [index]
	})
}
function segment(scene: Scene, from?: string, through = from) {
	const start = scene.lines.findIndex((line) => line.id === from)
	const stop = scene.lines.findIndex((line) => line.id === through)
	return start < 0 || stop < start ? [] : scene.lines.slice(start, stop + 1)
}

// 停顿可以移走或移除，文字不会。两版都从原位置之后的同一句起播，
// 由播放器带上该版本紧邻的停顿。场尾没有下一句时，从上一句起播。
function playbackAnchor(scene: Scene, first: Line) {
	if (first.kind !== 'wait') return first
	const start = scene.lines.indexOf(first)
	return (
		scene.lines.find((line, i) => i > start && line.kind !== 'wait') ??
		scene.lines.findLast((line) => line.kind !== 'wait')
	)
}

function adoptedRange(review: Review, after: Scene) {
	const { scene, lines } = review
	const first = lines[0]
	// 不再用已移动的停顿界定选段，否则会漏掉原来紧随它的台词。
	const samePlace = (line: Line) => {
		if (line.kind !== 'wait') return true
		const moved = after.lines.find((item) => item.id === line.id)
		return (
			moved &&
			playbackAnchor(after, moved)?.id === playbackAnchor(scene, line)?.id
		)
	}
	const from = lines.find(samePlace) ?? playbackAnchor(scene, first)
	const through = lines.findLast(samePlace) ?? from
	return { from: from?.id, through: through?.id }
}

export function Direction({
	editor,
	workId,
	scenes,
	scene,
	lineId,
	selection,
	undoStack,
	chapterScope,
	onProposing,
	adoptArt,
	flush,
	compareHost,
	onComparing,
	stageHost,
	snapshot,
	replay,
	onPlay,
	onSelect,
	baseRevision,
	stale,
	busy,
	update,
	discuss,
}: Props) {
	const { t } = useTranslation('script')
	const labels = useDirectionLabels(workId, editor)
	const [tab, setTab] = useState(chapterScope ? 'check' : 'edit')
	const [instruction, setInstruction] = useState('')
	const [issues, setIssues] = useState<number[]>([])
	const problems = [
		t('说话的人不在画面里'),
		t('写了动作，人没动'),
		t('画面退回到前面了'),
		t('东西突然不见了'),
		t('太平淡'),
		t('太闹'),
	]
	const message = [...issues.map((i) => problems[i]), instruction.trim()]
		.filter(Boolean)
		.join('\n')
	const [review, setReview] = useState<Review>()
	const [manual, setManual] = useState(false)
	const [checking, setChecking] = useState(false)
	const [adopted, setAdopted] = useState<Scene[]>()
	const [artBusy, setArtBusy] = useState(false)
	const [error, report] = useState<string>()
	const [working, wait] = useState<'director' | 'preview' | 'adopt'>()
	const cancel = useRef<() => void>(undefined)
	const [footer, setFooter] = useState<HTMLDivElement | null>(null)
	const viewport = useRef<HTMLDivElement>(null)
	const chapterId = editor.chapter.chapterId
	const range = selection?.sceneId === scene.sceneId ? selection : undefined
	const fromLineId = range?.fromLineId ?? lineId
	const lines = useMemo(
		() => segment(scene, fromLineId, range?.toLineId),
		[scene, fromLineId, range?.toLineId],
	)
	const request = useCallback(
		(section: Scene, part: Line[]): DirectionRequest => ({
			workId,
			chapterId,
			baseRevision,
			scenes: scenes.map(encode),
			sceneId: section.sceneId,
			fromLineId: part[0].id,
			toLineId: part[part.length - 1].id,
		}),
		[workId, chapterId, baseRevision, scenes],
	)
	const first = lines[0]
	const end = lines.at(-1)
	const active = review?.scene ?? scene
	const part = review?.lines ?? lines
	const start = active.lines.indexOf(part[0]) + 1
	const span =
		part.length > 1
			? t('第 {{from}}–{{to}} 行', { from: start, to: start + part.length - 1 })
			: t('第 {{n}} 行', { n: start })
	const changedDraft = t('要求、选段或草稿已变化，请重新预览。')
	const changedChapter = t('正式稿已变化，请重新打开本章再调整演出。')
	const scope = (section: Scene, part: Line[]) => ({
		sceneId: section.sceneId,
		first: part[0]?.id,
		end: part.at(-1)?.id,
		scenes,
		baseRevision,
	})
	const previous = useRef(scope(scene, lines))
	const proposing = !!review || !!working
	const locked = busy || stale || !!working
	useLayoutEffect(() => {
		onProposing(proposing)
	}, [onProposing, proposing])
	useLayoutEffect(
		() => () => {
			cancel.current?.()
			cancel.current = undefined
			onProposing(false)
		},
		[onProposing],
	)
	useLayoutEffect(() => {
		const prior = previous.current
		const moved =
			prior.sceneId !== scene.sceneId ||
			prior.first !== first?.id ||
			prior.end !== end?.id
		const edited =
			prior.scenes !== scenes || prior.baseRevision !== baseRevision
		previous.current = {
			sceneId: scene.sceneId,
			first: first?.id,
			end: end?.id,
			scenes,
			baseRevision,
		}
		if (!moved && !edited && !stale) return
		if (moved) {
			if (lines.length > 1) setTab('edit')
			setChecking(false)
			setManual(false)
			setAdopted(undefined)
		}
		if (working === 'adopt' || (!review && !cancel.current)) return
		cancel.current?.()
		cancel.current = undefined
		wait(undefined)
		onPlay()
		if (
			!stale &&
			!moved &&
			review?.proposal.art &&
			!artBusy &&
			review.proposal.art.targets.some((target) => target.status !== 'missing')
		) {
			setReview({
				...review,
				scene,
				lines,
				request: request(scene, lines),
				stale: true,
				changed: undefined,
				registry: undefined,
			})
			return
		}
		setReview(undefined)
		report(stale ? changedChapter : changedDraft)
	}, [
		scenes,
		scene,
		lines,
		request,
		first?.id,
		end?.id,
		baseRevision,
		stale,
		review,
		working,
		artBusy,
		changedChapter,
		changedDraft,
		onPlay,
	])
	useLayoutEffect(() => {
		if (selection?.target !== undefined) {
			cancel.current?.()
			cancel.current = undefined
			wait(undefined)
			setReview(undefined)
			report(undefined)
			onPlay()
			setTab('edit')
			setManual(true)
		}
	}, [selection, onPlay])
	const reviewing = !!review
	useLayoutEffect(() => {
		if (
			viewport.current &&
			(tab === 'check' || reviewing || manual || error || first?.id)
		)
			viewport.current.scrollTop = 0
	}, [tab, reviewing, manual, error, first?.id])
	function clear() {
		cancel.current?.()
		cancel.current = undefined
		wait(undefined)
		setReview(undefined)
		report(undefined)
		onPlay()
	}
	function back() {
		clear()
		if (checking) {
			setChecking(false)
			setManual(false)
			setTab('check')
		} else if (!review) setManual(false)
	}
	function run<T>(
		job: { promise: Promise<T>; cancel: () => void },
		done: (value: T) => void,
		mode: 'director' | 'preview' = 'preview',
		failed?: (cause: unknown) => void,
	) {
		const abort = () => job.cancel()
		cancel.current = abort
		wait(mode)
		report(undefined)
		onPlay()
		function finish() {
			if (cancel.current !== abort) return false
			cancel.current = undefined
			wait(undefined)
			return true
		}
		void job.promise.then(
			(value) => {
				if (finish()) done(value)
			},
			(cause) => {
				if (!finish()) return
				if (failed) failed(cause)
				else report(humanizeError(cause).message)
			},
		)
	}
	function play(
		source: Scene[],
		section: Scene,
		segment: Line[],
		registry?: Editor['registry'],
	) {
		const anchor = playbackAnchor(section, segment[0])
		if (!anchor) return
		const after = section.lines
			.slice(section.lines.indexOf(segment[segment.length - 1]) + 1)
			.find((l) => l.kind !== 'wait')
		const following = after ? section : scenes[scenes.indexOf(section) + 1]
		const through =
			after ??
			following?.lines.find((l) => l.kind !== 'wait') ??
			segment.findLast((l) => l.kind !== 'wait')
		onPlay({
			scenes: source,
			registry,
			sceneId: section.sceneId,
			lineId: anchor.id,
			through: through
				? { sceneId: following?.sceneId ?? section.sceneId, lineId: through.id }
				: undefined,
		})
	}
	function propose(
		op?: DirectionOp,
		section = scene,
		part = lines,
		text = message,
	) {
		const input = request(section, part)
		setAdopted(undefined)
		const job = window.novelive.call('direction.propose', {
			...input,
			...(op ? { manual: [op] } : { instruction: text }),
		})
		run(
			job,
			(proposal) => {
				const changed = proposal.scenes.map(readScene)
				setReview({
					proposal,
					selected: initialSelection(proposal),
					scene: section,
					lines: part,
					request: input,
					changed,
				})
				if (proposal.groups.some((group) => !group.artId))
					play(changed, section, part)
			},
			op ? 'preview' : 'director',
		)
	}
	function preview(next: Review, validateArt = false) {
		const { proposal, request } = next
		const groups = picked(next).filter((group) => ready(proposal, group))
		const bound =
			proposal.art &&
			(validateArt ||
				proposal.art.targets.some((target) => target.status === 'ready'))
				? { planId: proposal.art.planId, revision: proposal.art.revision }
				: undefined
		const pending = { ...next, changed: undefined, registry: undefined }
		setReview(pending)
		if (!groups.length && !bound) {
			onPlay()
			report(undefined)
			return
		}
		run(
			window.novelive.call('direction.preview', {
				...request,
				basis: proposal.basis,
				groups,
				art: bound,
			}),
			(result) => {
				const changed = result.scenes.map(readScene)
				setReview({ ...next, changed, registry: result.registry })
				if (groups.length)
					play(changed, next.scene, next.lines, result.registry)
			},
			'preview',
			(cause) => {
				if (validateArt) setReview({ ...pending, stale: true })
				report(humanizeError(cause).message)
			},
		)
	}
	function resume({ plan: saved, drawing, draw }: OpenPlan) {
		const origin = scenes.find((item) => item.sceneId === saved.sceneId)
		const original = origin && segment(origin, saved.fromLineId, saved.toLineId)
		const intact = !!original?.length
		const section = origin && intact ? origin : scene
		const part = original?.length ? original : lines
		if (!part.length) {
			report(t('原来的选段已删除，请先在左边选择新位置。'))
			return
		}
		previous.current = scope(section, part)
		onSelect(section.sceneId, part[0].id, part[part.length - 1].id)
		setManual(false)
		setAdopted(undefined)
		setChecking(false)
		setIssues([])
		setInstruction('')
		const input = request(section, part)
		const proposal = { ...saved, scenes: input.scenes }
		const next = {
			proposal,
			request: input,
			selected:
				drawing && draw
					? draw.selected
					: resumeSelection(saved.groups, saved.art.targets, draw),
			scene: section,
			lines: part,
		}
		if (intact && !drawing) preview(next, true)
		else {
			report(undefined)
			onPlay()
			setReview({
				...next,
				stale: !intact,
				resuming: drawing ? (draw?.assetIds ?? []) : undefined,
			})
		}
	}
	function apply(current: Review, changed: Scene[]) {
		const after = changed[scenes.indexOf(current.scene)]
		const { from, through } = adoptedRange(current, after)
		clear()
		setManual(false)
		setInstruction('')
		setIssues([])
		if (checking) {
			queue.adopted(changed)
			setChecking(false)
			setTab('check')
		} else setAdopted(changed)
		if (from) {
			previous.current = {
				...scope(after, segment(after, from, through)),
				scenes: changed,
			}
			onSelect(after.sceneId, from, through)
		}
	}
	async function adopt(current: Review) {
		const { proposal, request } = current
		const groups = picked(current)
		if (
			!current.changed ||
			!groups.length ||
			!groups.every((group) => ready(proposal, group))
		)
			return
		const input = { ...request, basis: proposal.basis, groups }
		if (proposal.art && groups.some((group) => group.artId)) {
			wait('adopt')
			onPlay()
			report(undefined)
			try {
				const { scenes: changed, pendingMaterialization } = await adoptArt({
					...input,
					planId: proposal.art.planId,
					revision: proposal.art.revision,
				})
				if (pendingMaterialization) clear()
				else apply(current, changed)
			} catch (cause) {
				wait(undefined)
				report(humanizeError(cause).message)
			}
			return
		}
		run(window.novelive.call('direction.preview', input), (result) => {
			const changed = result.scenes.map(readScene)
			// 保存会清空已删除的旧选段，之后再定位到原停顿后的台词。
			update(changed)
			apply(current, changed)
		})
	}
	function editFinding(director: boolean) {
		return (sceneId: string, from: string, through: string, text: string) => {
			const section = scenes.find((item) => item.sceneId === sceneId)
			const part = section && segment(section, from, through)
			if (!section || !part?.length) {
				report(changedDraft)
				return
			}
			clear()
			previous.current = scope(section, part)
			onSelect(sceneId, from, through, text)
			setTab('edit')
			setChecking(true)
			setInstruction(text)
			setIssues([])
			setAdopted(undefined)
			setManual(!director)
			if (director) propose(undefined, section, part, text)
		}
	}
	const queue = useScreeningQueue({
		undoStack,
		editor,
		scenes,
		sceneId: scene.sceneId,
		lineId,
		stageHost,
		chapterScope,
		assetName: labels.asset,
		replay,
		busy,
		stale,
		update,
		visible: tab === 'check',
		onStop: () => onPlay(),
		onSelect,
		onPlay: (sceneId, lineId, through, source = scenes) => {
			onSelect(sceneId, lineId)
			onPlay({ sceneId, lineId, scenes: source, through })
		},
		onEdit: editFinding(false),
		onPropose: editFinding(true),
	})
	function difference(group: DirectionGroup) {
		return group.changes.map(({ lineId, before, after }) => {
			const index = active.lines.findIndex((line) => line.id === lineId)
			const name = index < 0 ? t('衔接') : t('第 {{n}} 行', { n: index + 1 })
			// 一句上可以同时有布景、登场和表情。只展示这一组实际替换的部分。
			let left = 0,
				right = 0
			const common = Math.min(before.length, after.length)
			while (left < common && before[left] === after[left]) left++
			while (
				left + right < common &&
				before.at(-1 - right) === after.at(-1 - right)
			)
				right++
			const cues = (lines: string[]) =>
				lines
					.slice(left, lines.length - right)
					.map((raw) => labels.cue(raw, review?.proposal.needArt))
					.join(' · ')
			const previous = cues(before)
			const next = cues(after)
			return `${name} · ${previous ? previous + ' → ' : '+ '}${next || t('移除')}`
		})
	}
	async function handoff() {
		const before = active.lines[active.lines.indexOf(part[0]) - 1]
		const after = active.lines[active.lines.indexOf(part[part.length - 1]) + 1]
		const context = [
			span,
			before && t('前一句：{{text}}', { text: plain(before.body) }),
			after && t('后一句：{{text}}', { text: plain(after.body) }),
			message,
			review?.proposal.reason,
			...(review
				? picked(review).flatMap((g) => [g.reason, ...difference(g)])
				: []),
			...(review?.proposal.needArt.map((need) =>
				[need.name, need.description, need.reason].join(' · '),
			) ?? []),
		]
			.filter(Boolean)
			.join(' · ')
		const surface = stageHost.current
		let frame: string | undefined
		if (surface?.checkVisibility() && surface.querySelector('canvas')) {
			const rect = stageCaptureRect(surface.getBoundingClientRect(), {
				width: window.innerWidth,
				height: window.innerHeight,
			})
			if (rect.width && rect.height && window.novelive.host.captureStage) {
				surface.dataset.capturing = 'true'
				try {
					await new Promise(requestAnimationFrame)
					if (surface.isConnected)
						frame = await window.novelive.host.captureStage(rect)
				} catch (cause) {
					report(humanizeError(cause).message)
				} finally {
					delete surface.dataset.capturing
				}
			}
		}
		if (surface?.isConnected) discuss(active, part, context, frame)
	}
	const playAction = (
		source: Scene[],
		label: string,
		registry?: Editor['registry'],
	) => (
		<Button
			size="sm"
			icon={Play}
			aria-pressed={replay?.scenes === source}
			variant={replay?.scenes === source ? 'secondary' : 'ghost'}
			disabled={locked}
			onClick={() => play(source, active, part, registry)}
		>
			{label}
		</Button>
	)
	function details(group: DirectionGroup) {
		const impact =
			group.influence &&
			scenes.find((s) => s.sceneId === group.influence?.sceneId)
		const affected =
			impact?.lines.findIndex((line) => line.id === group.influence?.lineId) ??
			-1
		const changed = review?.changed
		return (
			<Details size="compact" summary={t('具体改动')}>
				<div className={s.cue}>
					{difference(group).map((text) => (
						<span key={text}>{text}</span>
					))}
					{impact &&
						affected >= 0 &&
						changed &&
						review &&
						selected.includes(group) &&
						ready(review.proposal, group) && (
							<Button
								size="sm"
								variant="ghost"
								onClick={() =>
									onPlay({
										sceneId: impact.sceneId,
										lineId: impact.lines[affected].id,
										scenes: changed,
										registry: review.registry,
									})
								}
							>
								{t('影响至 {{scene}} 第 {{n}} 行', {
									scene: impact.title,
									n: affected + 1,
								})}
							</Button>
						)}
				</div>
			</Details>
		)
	}
	const stage =
		snapshot?.position.sceneId === scene.sceneId &&
		(snapshot.position.sentenceId === first?.id || first?.kind === 'wait')
			? snapshot.stage
			: undefined
	const selected = review ? picked(review) : []
	const pendingArt =
		review && selected.some((group) => !ready(review.proposal, group))
	const effective =
		review && selected.some((group) => ready(review.proposal, group))
	const hasGroups = !!review?.proposal.groups.length
	const handoffAction = (
		<Button
			size="sm"
			variant="ghost"
			icon={MessageCircle}
			disabled={locked}
			onClick={handoff}
		>
			{t('和制片讨论')}
		</Button>
	)
	const adjusting = (
		<Button
			variant="secondary"
			disabled={locked}
			onClick={() => {
				setManual(true)
				clear()
			}}
		>
			{t('自己调整')}
		</Button>
	)
	const saved = adopted === scenes
	const editing = tab === 'edit'
	return (
		<Pane
			width={300}
			padding="none"
			scroll={false}
			testId="direction-inspector"
		>
			<div className={s.top}>
				<SegmentedTabs
					fullWidth
					ariaLabel={t('演出')}
					items={[
						{ value: 'edit', label: t('修改') },
						{ value: 'check', label: t('检查'), disabled: proposing },
					]}
					value={tab}
					onChange={(value) => {
						clear()
						setManual(false)
						setChecking(false)
						setTab(value)
					}}
				/>
			</div>
			<ScrollArea
				className={s.scroll}
				viewportClassName={s.body}
				viewportRef={viewport}
			>
				<div className={s.stack}>
					{(stale || error) && (
						<ErrorNotice message={stale ? changedChapter : error} />
					)}
					{!editing ? (
						<Screening queue={queue} />
					) : (
						<>
							{!review && !manual && !working && (
								<ResumeArt
									workId={workId}
									chapterId={chapterId}
									scenes={scenes}
									onResume={resume}
									disabled={locked}
								/>
							)}
							{working && (
								<span role="status" className="ink-shimmer">
									{working === 'director'
										? t('导演正在看这几句')
										: working === 'adopt'
											? t('正在放进草稿')
											: t('正在准备演出')}
								</span>
							)}
							{review ? (
								<div
									className={s.stack}
									data-testid="direction-review"
									inert={busy || working === 'adopt'}
								>
									<SectionLabel>
										{active.title} · {span}
									</SectionLabel>
									{!hasGroups && <span>{t('导演建议保留现在的演出。')}</span>}
									{!manual && <span>{review.proposal.reason}</span>}
									{hasGroups && !review.stale && (
										<>
											<div className={s.cueActions}>
												{playAction(scenes, t('现在'))}
												{effective && review.changed ? (
													playAction(review.changed, t('改后'), review.registry)
												) : (
													<Button
														icon={Play}
														size="sm"
														variant="ghost"
														disabled={!effective || locked || artBusy}
														onClick={() => preview(review)}
													>
														{t('改后')}
													</Button>
												)}
											</div>
											{pendingArt && (
												<span className={s.meta}>{t('不含还没画的图')}</span>
											)}
											{review.proposal.art &&
												review.proposal.groups.some(
													(group) => !group.artId,
												) && <SectionLabel>{t('现有图就能改')}</SectionLabel>}
											{review.proposal.groups.map((group, index) =>
												group.artId ? null : (
													<div
														key={JSON.stringify(group.ops)}
														className={s.group}
													>
														<Checkbox
															label={manual ? t('手动调整演出') : group.reason}
															checked={review.selected.includes(index)}
															disabled={locked || artBusy}
															onChange={(checked) =>
																preview({
																	...review,
																	selected: checked
																		? [...review.selected, index]
																		: review.selected.filter(
																				(i) => i !== index,
																			),
																})
															}
														/>
														{details(group)}
													</div>
												),
											)}
										</>
									)}
									{review.proposal.art && (
										<DirectionArt
											key={review.proposal.art.planId}
											proposal={review.proposal}
											selected={review.selected}
											resuming={review.resuming}
											onSelect={(selected) => preview({ ...review, selected })}
											request={review.request}
											registry={editor.registry}
											flush={flush}
											lineNumber={(id) =>
												active.lines.findIndex((line) => line.id === id) + 1
											}
											disabled={locked}
											onBusy={setArtBusy}
											stale={!!review.stale}
											compareHost={compareHost}
											onComparing={onComparing}
											footer={footer}
											renderDetails={details}
											onUpdate={(proposal, selected) =>
												preview(
													{
														...review,
														proposal,
														resuming: undefined,
														selected: selected ?? initialSelection(proposal),
														stale: false,
													},
													true,
												)
											}
											onDismiss={back}
										/>
									)}
									{handoffAction}
								</div>
							) : first && end ? (
								<div
									className={s.stack}
									inert={locked && working !== 'director'}
								>
									{saved && (
										<span role="status">
											{t('已放进草稿。点右上角「应用修改」后生效。')}
										</span>
									)}
									<div className={s.cueActions}>
										{(manual || checking) && (
											<IconButton
												icon={ChevronLeft}
												size="sm"
												label={t('返回')}
												disabled={locked}
												onClick={back}
											/>
										)}
										<SectionLabel>{span}</SectionLabel>
										{playAction(scenes, saved ? t('再看一遍') : t('重播'))}
									</div>
									<span className={s.meta}>
										{first.kind === 'wait' ? t('停顿') : plain(first.body)}
									</span>
									{manual ? (
										<StageEdit
											key={[
												scene.sceneId,
												first.id,
												end.id,
												range?.target ?? '-',
											].join(':')}
											editor={editor}
											lines={scene.lines}
											selected={lines}
											stage={stage}
											initialTarget={range?.target}
											labels={labels}
											onPreview={propose}
											footer={footer}
											disabled={locked}
										/>
									) : (
										<>
											<div className={s.group}>
												<SectionLabel>{t('哪里不对？')}</SectionLabel>
												<div className={s.issues}>
													{problems.map((label, i) => (
														<Checkbox
															key={label}
															label={label}
															checked={issues.includes(i)}
															disabled={locked}
															onChange={(checked) =>
																setIssues((current) => {
																	if (!checked)
																		return current.filter((n) => n !== i)
																	const opposite =
																		i === 4 ? 5 : i === 5 ? 4 : undefined
																	return [
																		...current.filter((n) => n !== opposite),
																		i,
																	]
																})
															}
														/>
													))}
												</div>
											</div>
											<Textarea
												aria-label={t('给导演的要求')}
												placeholder={t('补充一句，可不填')}
												value={instruction}
												readOnly={locked}
												onChange={setInstruction}
												rows={2}
											/>
											{message.length > 4000 && (
												<ErrorNotice
													message={t('请将要求缩短到 4000 字以内。')}
												/>
											)}
											{handoffAction}
										</>
									)}
								</div>
							) : (
								<span>
									{scene.lines.length
										? t('在左边点一句。按住 Shift 再点，可选一段。')
										: t('请先补全空白台词，或删除空行。')}
								</span>
							)}
						</>
					)}
				</div>
			</ScrollArea>
			{editing && (first || review) && (
				<div className={s.footer}>
					<div className={s.slot} ref={setFooter} />
					{working ? (
						working !== 'adopt' && <Button onClick={back}>{t('取消')}</Button>
					) : review ? (
						<>
							{hasGroups && !pendingArt && !review.stale && !artBusy && (
								<Button
									variant="primary"
									disabled={locked || !selected.length || !review.changed}
									onClick={() => adopt(review)}
								>
									{t('采用到草稿')}
								</Button>
							)}
							<Button variant="ghost" disabled={busy} onClick={back}>
								{checking
									? t('返回检查')
									: hasGroups
										? t('返回修改')
										: t('换个说法')}
							</Button>
							{!hasGroups && adjusting}
						</>
					) : (
						!manual && (
							<>
								<Button
									variant="primary"
									disabled={locked || !message || message.length > 4000}
									onClick={() => propose()}
								>
									{t('请导演改')}
								</Button>
								{adjusting}
							</>
						)
					)}
				</div>
			)}
		</Pane>
	)
}
