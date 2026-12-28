import {
	type CommandInput,
	type CommandOutput,
	commandError,
} from '@novelive/creator/contract'
import { Check, Clapperboard, Play, Trash2 } from 'lucide-react'
import { useEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { useSearchParams } from 'react-router-dom'
import {
	formatParagraphLabel,
	formatParagraphRange,
} from '../../format/chapter'
import { formatErrorText, humanizeError } from '../../format/errors'
import {
	Button,
	Card,
	ConfirmDialog,
	IconButton,
	LoadingState,
	ReadingColumn,
	ScrollArea,
	Select,
	StandardPage,
} from '../../kit'
import type { LibrarySelection } from '../library'
import { importedWork } from './api'
import s from './Sample.module.css'
import { SampleArt } from './SampleArt'
import { SampleStage } from './SampleStage'

export const sampleReturnKey = 'novelive.create.sampleReturn'
type Source = CommandOutput<'sample.open'>
type Choice = { first: number; last: number }

function paragraphOption(index: number, text: string) {
	const clipped = /^(.{24})./su.exec(text)
	return `${index + 1} · ${clipped ? `${clipped[1]}…` : text}`
}

function ends(source: Source, first: number) {
	let characters = 0
	const indices = []
	for (let i = first; i < first + source.maxParagraphs; i++) {
		const p = source.paragraphs[i]
		if (!p?.eligible || characters + p.text.length > source.maxCharacters) break
		characters += p.text.length
		indices.push(i)
	}
	return indices
}

function suggested(
	source: Source,
	first = source.paragraphs.findIndex(
		(p) => p.eligible && p.text.length <= source.maxCharacters,
	),
): Choice {
	let last = first
	let characters = 0
	for (const i of ends(source, first)) {
		characters += source.paragraphs[i].text.length
		last = i
		if (characters >= 500 || i - first >= 5) break
	}
	return { first, last }
}

function fromSample(source: Source, ids: string[]): Choice {
	const first = source.paragraphs.findIndex((p) => p.id === ids[0])
	return { first, last: first + ids.length - 1 }
}

export function Sample({
	workId,
	fromLibrary,
	go,
	onSelectWork,
}: {
	workId: string
	fromLibrary: boolean
	go: (path: string) => void
	onSelectWork: (work: LibrarySelection) => void
}) {
	const { t } = useTranslation('create')
	const [source, setSource] = useState<Source>()
	const [model, setModel] = useState('')
	const [choice, choose] = useState<Choice>({ first: -1, last: -1 })
	const [playing, play] = useState<'generated' | 'replay'>()
	const [phase, setPhase] = useState<'preparing' | 'writing'>()
	const [busy, setBusy] = useState<
		'loading' | 'writing' | 'saving' | 'starting' | 'drawing'
	>()
	const [issue, fail] = useState<string | { refusal: string }>('')
	const [cancelled, setCancelled] = useState(false)
	const [confirm, setConfirm] = useState<'discard' | 'start' | 'run'>()
	const [stopped, setStopped] = useState(false)
	const [pendingArt, setPendingArt] = useState(false)
	const [progress, setProgress] = useState<CommandOutput<'sample.run'>['art']>()
	const dispatch = useRef<(() => void) | undefined>(undefined)
	const cancel = useRef<(() => void) | undefined>(undefined)
	const active = useRef(false)
	const [query] = useSearchParams()
	const [request, open] = useState<{
		chapterId?: string
		pick?: boolean
		selected?: Choice
		notice?: string
	}>(() => {
		const chapterId = query.get('chapter')
		if (!chapterId) return {}
		return {
			chapterId,
			pick: true,
			selected: {
				first: Number(query.get('first')),
				last: Number(query.get('last')),
			},
		}
	})
	useEffect(() => {
		active.current = true
		sessionStorage.removeItem(sampleReturnKey)
		const back = (event: KeyboardEvent) => {
			if (
				fromLibrary ||
				event.key !== 'Escape' ||
				event.defaultPrevented ||
				document.querySelector(
					'[aria-modal="true"], [data-testid="shell-session"]',
				)
			)
				return
			event.preventDefault()
			go('/studio')
		}
		document.addEventListener('keydown', back)
		return () => {
			document.removeEventListener('keydown', back)
			active.current = false
			cancel.current?.()
		}
	}, [fromLibrary, go])
	useEffect(() => {
		let live = true
		setBusy('loading')
		fail(request.notice ?? '')
		setProgress(undefined)
		setCancelled(false)
		const { chapterId, pick, selected } = request
		void window.novelive
			.call('sample.open', { workId, chapterId })
			.promise.then(
				(data) => {
					if (!live) return
					const { writer } = data
					setModel(
						writer?.problems.length
							? ''
							: [
									writer?.provider?.name,
									writer?.model?.label || writer?.model?.id,
								]
									.filter(Boolean)
									.join(' / '),
					)
					setSource(data)
					if (!chapterId || (data.latest && !data.latest.adopted))
						setPendingArt(
							!!data.latest?.art?.targets.some((item) => item.drawn),
						)
					if (selected && ends(data, selected.first).includes(selected.last))
						choose(selected)
					else
						choose(
							data.latest
								? fromSample(data, data.latest.sourceIds)
								: suggested(data),
						)
					play(data.latest && !pick ? 'replay' : undefined)
				},
				(error) => {
					if (live) fail(formatErrorText(humanizeError(error)))
				},
			)
			.finally(() => {
				if (live) setBusy(undefined)
			})
		return () => {
			live = false
		}
	}, [request, workId])

	const settings = () => {
		const params = new URLSearchParams({ sample: workId })
		if (fromLibrary) params.set('from', 'library')
		if (source && !playing) {
			params.set('chapter', source.chapterId)
			params.set('first', String(choice.first))
			params.set('last', String(choice.last))
		}
		sessionStorage.setItem(sampleReturnKey, `/create?${params}`)
		go('/settings/models?returnTo=/create&resume=sample')
	}
	const latest = source?.latest
	const current = playing ? latest : undefined
	const drawing =
		busy === 'drawing' ||
		!!current?.art?.targets.some((item) => item.status === 'drawing')
	const art = drawing && progress ? progress : current?.art
	const locked = !!busy || drawing
	const chapterId = source?.chapterId
	const sampleId = current?.sampleId
	// Poll only the strip during a batch. Replacing playback on every tick would restart the dialogue.
	useEffect(() => {
		if (!drawing || !sampleId || busy === 'loading') return
		let live = true
		let timer: number
		const poll = async () => {
			try {
				const data = await window.novelive.call('sample.open', {
					workId,
					chapterId,
				}).promise
				if (!live || (busy === 'drawing' && !dispatch.current)) return
				const next = data.latest?.art
				if (
					busy !== 'drawing' &&
					!next?.targets.some((item) => item.status === 'drawing')
				) {
					setProgress(undefined)
					setSource(data)
					setPendingArt(!!next?.targets.some((item) => item.drawn))
					return
				}
				if (data.latest?.sampleId === sampleId) setProgress(next)
				timer = window.setTimeout(poll, 1200)
			} catch (error) {
				if (live) fail(formatErrorText(humanizeError(error)))
			}
		}
		timer = window.setTimeout(poll, 800)
		return () => {
			live = false
			clearTimeout(timer)
		}
	}, [workId, chapterId, sampleId, drawing, busy])
	const { first, last } = choice
	const selection =
		first < 0 ? [] : (source?.paragraphs.slice(first, last + 1) ?? [])
	const chapter = source?.chapters.find(
		(ch) => ch.chapterId === source.chapterId,
	)
	const adopted = source?.adopted
	const reference = source?.chapters.find(
		(ch) => ch.chapterId === adopted?.chapterId,
	)
	const act = async (
		action:
			| 'run'
			| 'adopt'
			| 'discard'
			| 'start'
			| 'plan'
			| CommandInput<'sample.drawArt'>,
	) => {
		if (locked || !source || dispatch.current) return
		const drawingOrder = typeof action !== 'string'
		setBusy(
			drawingOrder
				? 'drawing'
				: action === 'run'
					? 'writing'
					: action === 'start'
						? 'starting'
						: 'saving',
		)
		setStopped(false)
		fail('')
		setCancelled(false)
		const { chapterId, revision } = source
		try {
			if (action === 'start') {
				const check = await window.novelive.call('config.preflight', { workId })
					.promise
				if (!active.current) return
				if (!check.ok) return settings()
				const work = await importedWork(workId, '')
				if (!active.current) return
				await window.novelive.call('crew.start', { workId }).promise
				if (active.current) {
					onSelectWork(work)
					go('/studio')
				}
			} else if (action === 'run') {
				const actionId = crypto.randomUUID()
				const off = window.novelive.on('event', ({ scope, scopeId, event }) => {
					if (
						scope === 'work' &&
						scopeId === workId &&
						event.type === 'action.progress' &&
						event.payload.kind === 'sample' &&
						event.payload.workId === workId &&
						event.payload.actionId === actionId
					)
						setPhase(event.payload.phase)
				})
				const run = window.novelive.call('sample.run', {
					actionId,
					workId,
					chapterId,
					revision,
					sourceIds: selection.map((p) => p.id),
				})
				cancel.current = () => run.cancel()
				const result = await run.promise.finally(off)
				setSource({ ...source, latest: result })
				setPendingArt(false)
				play('generated')
			} else if (latest) {
				const input = { workId, chapterId, sampleId: latest.sampleId }
				if (drawingOrder || action === 'plan') {
					const call = drawingOrder
						? window.novelive.call('sample.drawArt', action)
						: window.novelive.call('sample.planArt', input)
					// Unlike the writer, an accepted image request must survive navigation.
					if (drawingOrder) dispatch.current = () => call.cancel()
					const result = await call.promise
					setSource({ ...source, latest: result })
					setPendingArt(!!result.art?.targets.some((item) => item.drawn))
				} else if (action === 'adopt') {
					await window.novelive.call('sample.adopt', {
						...input,
						artRevision: latest.art?.revision,
					}).promise
					setPendingArt(false)
					open({})
				} else {
					await window.novelive.call('sample.discard', input).promise
					setSource(undefined)
					open({ pick: true })
				}
			}
		} catch (error) {
			const code = commandError.check(error) ? error.code : undefined
			if (drawingOrder || code === 'proposal_conflict') {
				open({
					notice:
						code === 'cancelled'
							? undefined
							: formatErrorText(humanizeError(error)),
				})
			} else if (code === 'cancelled') setCancelled(true)
			else if (commandError.check(error) && error.refusal)
				fail({ refusal: formatErrorText(humanizeError(error)) })
			else fail(formatErrorText(humanizeError(error)))
		} finally {
			dispatch.current = undefined
			setProgress(undefined)
			setPhase(undefined)
			cancel.current = undefined
			setBusy(undefined)
		}
	}
	return (
		<StandardPage
			title={t('先看样片')}
			testId="sample-page"
			parentLabel={fromLibrary ? t('书库') : t('制作台')}
			onBack={() => go(fromLibrary ? '/' : '/studio')}
			actions={
				source && (
					<Button
						icon={Play}
						variant={current?.adopted ? 'primary' : 'secondary'}
						loading={busy === 'starting'}
						disabled={locked}
						onClick={() => (pendingArt ? setConfirm('start') : act('start'))}
					>
						{t('开始制作')}
					</Button>
				)
			}
		>
			<ReadingColumn
				width={current ? 'board' : 880}
				className={current ? `${s.column} ${s.preview}` : s.column}
			>
				{issue && (
					<div role="alert" className={s.lineup}>
						<span>{typeof issue === 'string' ? issue : issue.refusal}</span>
						{typeof issue === 'string' ? (
							<Button disabled={!!busy} onClick={() => open({})}>
								{t('重新载入')}
							</Button>
						) : (
							<Button disabled={!!busy} onClick={settings}>
								{t('前往模型设置')}
							</Button>
						)}
					</div>
				)}
				{!source && busy && <LoadingState text={t('正在读取')} />}
				{source && (
					<>
						<div className={s.lineup}>
							<h2 className={s.title}>{source.title}</h2>
							{current ? (
								<span>
									{chapter?.title} ·{' '}
									{first === last
										? formatParagraphLabel(first + 1)
										: formatParagraphRange(first + 1, last + 1)}
								</span>
							) : (
								<div className={s.chapter}>
									<Select
										aria-label={t('章节')}
										value={source.chapterId}
										disabled={!!busy}
										options={source.chapters.map((ch, index) => ({
											label: `${index + 1} · ${ch.title}`,
											value: ch.chapterId,
										}))}
										onChange={(chapterId) => open({ chapterId, pick: true })}
									/>
								</div>
							)}
						</div>
						{current ? (
							<>
								<SampleStage
									key={`${current.sampleId}:${current.adopted}:${current.art?.revision ?? ''}`}
									workId={workId}
									result={current}
									firstPreview={playing === 'generated' && !current.art}
								>
									<Button
										size="sm"
										disabled={locked}
										onClick={() => play(undefined)}
									>
										{t('重新选段')}
									</Button>
									<IconButton
										size="sm"
										icon={Trash2}
										label={t('丢弃样片')}
										disabled={locked}
										onClick={() => setConfirm('discard')}
									/>
									{(!art ||
										(current.adopted &&
											art.targets.some(
												(item) =>
													item.drawn ||
													(item.status !== 'ready' &&
														item.status !== 'unknown'),
											))) && (
										<Button
											size="sm"
											disabled={locked}
											onClick={() => act('plan')}
										>
											{art ? t('继续配图') : t('配上画面')}
										</Button>
									)}
									{!current.adopted && (
										<Button
											variant="primary"
											icon={Check}
											disabled={locked}
											onClick={() => act('adopt')}
										>
											{t('采用这版')}
										</Button>
									)}
								</SampleStage>
								{art && (
									<SampleArt
										workId={workId}
										chapterId={source.chapterId}
										sampleId={current.sampleId}
										art={art}
										adopted={current.adopted}
										busy={locked}
										drawing={drawing}
										settings={settings}
										draw={act}
										stop={
											busy === 'drawing' && !stopped
												? () => {
														setStopped(true)
														dispatch.current?.()
													}
												: undefined
										}
									/>
								)}
								{stopped && (
									<p role="status">
										{t('已停止发送。已发出的请求仍会收图，也可能计费。')}
									</p>
								)}
							</>
						) : (
							<>
								{selection.length ? (
									<>
										<div className={s.range}>
											<label htmlFor="sample-first">
												{t('起始段落')}
												<Select
													id="sample-first"
													disabled={!!busy}
													value={String(first)}
													options={source.paragraphs.map((p, i) => ({
														label: paragraphOption(i, p.text),
														value: String(i),
														disabled:
															!p.eligible ||
															p.text.length > source.maxCharacters,
													}))}
													onChange={(v) => choose(suggested(source, Number(v)))}
												/>
											</label>
											<label htmlFor="sample-last">
												{t('结束段落')}
												<Select
													id="sample-last"
													disabled={!!busy}
													value={String(last)}
													options={ends(source, first).map((i) => ({
														label: paragraphOption(
															i,
															source.paragraphs[i].text,
														),
														value: String(i),
													}))}
													onChange={(v) => choose({ first, last: Number(v) })}
												/>
											</label>
										</div>
										<Card padding="none">
											<ScrollArea
												key={first}
												className={s.excerpt}
												viewportTestId="sample-source"
											>
												<div className={s.original}>
													{selection.map((p) => (
														<p key={p.id}>{p.text}</p>
													))}
												</div>
											</ScrollArea>
										</Card>
										<p>
											{t(
												'已选 {{paragraphs}} 段 · {{characters}} 字，最多连续 {{maxParagraphs}} 段、{{maxCharacters}} 字。',
												{
													paragraphs: selection.length,
													characters: selection.reduce(
														(sum, p) => sum + p.text.length,
														0,
													),
													maxParagraphs: source.maxParagraphs,
													maxCharacters: source.maxCharacters,
												},
											)}
										</p>
									</>
								) : (
									<p>{t('本章没有符合长度限制的段落，请换一章。')}</p>
								)}
								<p>
									{t(
										'只用选中的原文试写。预计请求文字模型 {{turns}} 次（备料、写稿），图片 {{images}} 次。提示词和回复也计入用量，费用以供应商为准。',
										{ turns: source.textTurns, images: source.imageRequests },
									)}{' '}
									{t('试写后可再决定是否配图。')}
								</p>
								{cancelled && <p role="status">{t('已取消')}</p>}
								<div className={s.lineup}>
									<span>
										{model
											? t('编剧 · {{model}}', { model })
											: t('请先为编剧配置文字模型')}
									</span>
									{latest && (
										<Button
											disabled={!!busy}
											onClick={() => {
												choose(fromSample(source, latest.sourceIds))
												play('replay')
											}}
										>
											{t('回看样片')}
										</Button>
									)}
									{busy === 'writing' ? (
										<>
											<span className="ink-shimmer" role="status">
												{phase === 'preparing'
													? t('1/2 · 正在备料')
													: phase === 'writing'
														? t('2/2 · 正在写稿')
														: t('正在试写')}
											</span>
											<Button onClick={() => cancel.current?.()}>
												{t('取消')}
											</Button>
										</>
									) : model ? (
										<Button
											variant="primary"
											icon={Clapperboard}
											disabled={!!busy || !selection.length}
											onClick={() =>
												pendingArt ? setConfirm('run') : act('run')
											}
										>
											{t('生成样片')}
										</Button>
									) : (
										<Button
											variant="primary"
											disabled={!!busy}
											onClick={settings}
										>
											{t('前往模型设置')}
										</Button>
									)}
								</div>
							</>
						)}
						<p role={adopted ? 'status' : undefined}>
							{art &&
								!current?.adopted &&
								t('配图可选，确认新画才使用图片模型额度。')}
							{current &&
								!current.adopted &&
								(art
									? t('采用时带入台词参考和 {{images}} 张可用图片。', {
											images: art.targets.filter(
												(item) => item.status === 'ready',
											).length,
										})
									: t('采用后，编剧会在正式制作时参考这几段，台词可能调整。'))}
							{adopted &&
								(current && !current.adopted
									? t('此前已采用《{{chapter}}》的 {{paragraphs}} 段。', {
											chapter: reference?.title,
											paragraphs: adopted.sourceIds.length,
										})
									: t(
											'正式制作会参考《{{chapter}}》已采用的 {{paragraphs}} 段。',
											{
												chapter: reference?.title,
												paragraphs: adopted.sourceIds.length,
											},
										))}
							{t('正式制作会另行使用模型额度。')}
							{current &&
								t('本次试写：输入 {{input}} · 输出 {{output}} Token', {
									input: current.usage.inputTokens,
									output: current.usage.outputTokens,
								})}
						</p>
						{confirm && (
							<ConfirmDialog
								open
								danger={confirm === 'discard'}
								title={
									confirm === 'discard'
										? t('丢弃样片')
										: confirm === 'run'
											? t('生成样片')
											: t('开始制作')
								}
								confirmLabel={confirm === 'discard' ? t('丢弃') : t('继续')}
								message={
									<>
										{confirm === 'discard' &&
											(current?.adopted
												? t(
														'正式制作将不再参考这几段。重新生成样片会再次使用模型额度。',
													)
												: t('重新生成样片会再次使用模型额度。'))}
										{pendingArt &&
											t('未采用的图片不会带入正式制作，之后可能需要重新绘制。')}
									</>
								}
								onCancel={() => setConfirm(undefined)}
								onConfirm={() => {
									setConfirm(undefined)
									void act(confirm)
								}}
							/>
						)}
					</>
				)}
			</ReadingColumn>
		</StandardPage>
	)
}
