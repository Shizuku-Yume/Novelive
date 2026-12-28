import type {
	DraftContent,
	GatePart,
	StyleDto,
	WorkStyleReference,
} from '@novelive/creator/contract'
import { lookName } from '@novelive/format/model'
import {
	BookmarkPlus,
	Brush,
	Check,
	CheckCheck,
	MessageCircle,
	Pencil,
	Plus,
	RotateCcw,
	Sparkles,
	X,
	ZoomIn,
} from 'lucide-react'
import { useEffect, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { useNavigate } from 'react-router-dom'
import { useJob } from '../../hooks/useJob'
import {
	Button,
	Chip,
	IconButton,
	ImageLightbox,
	KvRow,
	Pane,
	ReadingColumn,
	ScrollArea,
	StatusTag,
	StatusWord,
	Textarea,
	TextInput,
	Tile,
	TileActions,
	TileGrid,
	useToast,
	WorkbenchPage,
} from '../../kit'
import { useCandidates } from '../candidates'
import { useSessions } from '../sessions'
import { call, thumbnail } from '../studio'
import { type ReviewProps, resolve, useReviewDraft } from './api'
import { Impact } from './Impact'
import { ProposalLink } from './ProposalLink'
import { References } from './References'
import s from './Review.module.css'

type VisualProps = ReviewProps & { style: boolean }

async function samples(style: StyleDto) {
	return Promise.all(
		style.references
			.filter((r) => r.sampleStatus === 'confirmed')
			.slice(0, 4)
			.map(async (row) => {
				const src = await call('styleLibrary.readFile', {
					styleId: style.id,
					file: row.file,
				})
				return {
					id: row.id,
					url: 'data:' + src.mimeType + ';base64,' + src.bytesBase64,
				}
			}),
	)
}

export function Visual(props: VisualProps) {
	const { style, data, workId } = props
	const { t } = useTranslation('review')
	const { fail } = useJob()
	const [reference, setRef] = useState<WorkStyleReference>()
	const [source, setSource] = useState<string>()
	const [selected, select] = useState<string | undefined>(
		data.review?.target.id,
	)
	const [cards, show] = useState<{ id: string; url: string }[]>([])
	const [thumbs, setThumbs] = useState(new Map<string, string>())
	const parts =
		data.canvas.requiredParts?.filter(
			(p) => p.kind === (style ? 'style' : 'outfit'),
		) ?? []
	const looks = parts.map((p) => p.target.id)
	if (!style)
		for (const a of data.book.assets)
			if (
				a.kind === 'character' &&
				!a.baseAssetId &&
				!looks.includes(a.assetId)
			)
				looks.push(a.assetId)
	const assetId = style
		? (looks[0] ??
			data.book.assets.find((a) => a.kind === 'style')?.assetId ??
			'main_visual')
		: (selected ??
			parts.find((p) => p.status === 'ready')?.target.id ??
			looks[0])
	const part = parts.find((p) => p.target.id === assetId)
	const asset = data.book.assets.find((a) => a.assetId === assetId)
	const library = data.library?.styles.filter((x) => x.status === 'ready') ?? []
	const active = library.find((x) => x.id === (source ?? reference?.styleId))
	useEffect(() => {
		if (!style) return
		let live = true
		void call('styleLibrary.workReference', { workId }).then(
			(r) => {
				if (live) setRef(r)
			},
			(error) => {
				if (error?.code !== 'not_found') fail(error)
			},
		)
		return () => {
			live = false
		}
	}, [style, workId, fail])
	useEffect(() => {
		let live = true
		show([])
		if (active)
			void samples(active).then((rows) => {
				if (live) show(rows)
			}, fail)
		return () => {
			live = false
		}
	}, [active, fail])
	useEffect(() => {
		if (!style) return
		const readyStyles =
			data.library?.styles.filter((x) => x.status === 'ready') ?? []
		if (!readyStyles.length) return
		let live = true
		void Promise.all(
			readyStyles.map(async (item) => {
				const first =
					item.references.find((r) => r.sampleStatus === 'confirmed') ??
					item.references[0]
				if (!first) return undefined
				const src = await call('styleLibrary.readFile', {
					styleId: item.id,
					file: first.file,
				})
				return [
					item.id,
					'data:' + src.mimeType + ';base64,' + src.bytesBase64,
				] as const
			}),
		).then((pairs) => {
			if (!live) return
			const next = new Map<string, string>()
			for (const pair of pairs) if (pair) next.set(pair[0], pair[1])
			setThumbs(next)
		}, fail)
		return () => {
			live = false
		}
	}, [style, data.library, fail])
	function look(id: string) {
		const gate = parts.find((p) => p.target.id === id)
		const owner = data.book.bible.character.find(
			(x) => x.id === (gate?.characterId ?? id.split('/')[0]),
		)
		const outfit = owner?.costumes?.find(
			(x) => x.id === (gate?.outfitId ?? id.split('/')[1]),
		)
		const name =
			owner?.name ??
			data.book.assets.find((a) => a.assetId === id)?.name ??
			t('角色立绘')
		return {
			owner,
			outfit,
			gate,
			name,
			label: [name, outfit && lookName(outfit)].filter(Boolean).join(' · '),
		}
	}
	const aside = (
		<div className={s.sources}>
			<h3>{style ? t('画风来源') : t('主要角色')}</h3>
			{style ? (
				<>
					<Button
						variant="unstyled"
						className={s.choose}
						aria-pressed={!active}
						onClick={() => setSource('')}
					>
						<Sparkles size={16} strokeWidth={1.8} aria-hidden="true" />
						<span className={s.choiceTitle}>{t('自由创作')}</span>
						{!active && (
							<Check
								size={14}
								strokeWidth={1.8}
								className={s.choiceCheck}
								aria-hidden="true"
							/>
						)}
					</Button>
					<h3>{t('画风库')}</h3>
					{!library.length && (
						<span className={s.note}>
							{t('自由创作定稿后，可在回看时存入画风库。')}
						</span>
					)}
					{library.map((x) => {
						const refCount =
							x.references.filter((r) => r.sampleStatus === 'confirmed')
								.length || x.references.length
						return (
							<Button
								variant="unstyled"
								className={s.choose}
								key={x.id}
								aria-label={x.name}
								aria-pressed={x === active}
								onClick={() => setSource(x.id)}
							>
								<Tile variant="thumb" src={thumbs.get(x.id)} />
								<span className={s.choiceMeta}>
									<strong className={s.choiceTitle}>{x.name}</strong>
									<span className={s.choiceSub}>
										{t('{{count}} 张参考', { count: refCount })}
									</span>
								</span>
								{x === active && (
									<Check
										size={14}
										strokeWidth={1.8}
										className={s.choiceCheck}
										aria-hidden="true"
									/>
								)}
							</Button>
						)
					})}
				</>
			) : (
				looks.map((id) => {
					const info = look(id)
					const image =
						data.book.assets.find((a) => a.assetId === id)?.cachePath ??
						parts.find((p) => p.target.id === id)?.candidates[0]?.cachePath
					const statusText =
						info.gate?.status === 'accepted' || data.revisit
							? t('已采用')
							: t('待确认')
					return (
						<Button
							variant="unstyled"
							key={id}
							title={info.label}
							className={s.choose}
							aria-pressed={id === assetId}
							onClick={() => select(id)}
						>
							<Tile variant="avatar" src={image && thumbnail(image)} />
							<span className={s.choiceMeta}>
								<strong className={s.choiceTitle}>{info.name}</strong>
								<span className={s.lookSummary}>
									{info.outfit && (
										<>
											<span className={s.choiceTitle}>
												{lookName(info.outfit)}
											</span>{' '}
											·{' '}
										</>
									)}
									{statusText}
								</span>
							</span>
							{id === assetId && (
								<Check
									size={14}
									strokeWidth={1.8}
									className={s.choiceCheck}
									aria-hidden="true"
								/>
							)}
						</Button>
					)
				})
			)}
		</div>
	)
	return (
		<VisualPart
			key={[assetId, part?.proposalId, asset?.revision, active?.id].join(':')}
			{...props}
			part={part}
			aside={aside}
			assetId={assetId}
			active={active}
			cards={cards}
			look={assetId ? look(assetId) : undefined}
		/>
	)
}
function VisualPart({
	data,
	workId,
	back,
	title,
	style,
	part,
	aside,
	assetId,
	active,
	cards,
	look,
	refresh,
}: VisualProps & {
	part?: GatePart
	aside: React.ReactNode
	assetId: string
	active?: StyleDto
	cards: { id: string; url: string }[]
	look?: {
		owner?: ReviewProps['data']['book']['bible']['character'][number]
		outfit?: { description?: string }
		label: string
	}
}) {
	const { t } = useTranslation('review')
	const { open } = useSessions()
	const navigate = useNavigate()
	const toast = useToast()
	const { book, revisit } = data
	const asset = book.assets.find((a) => a.assetId === assetId)
	const ref =
		!revisit && part?.status === 'ready' ? part.decisionRef : undefined
	const waiting =
		style || revisit
			? []
			: (data.canvas.requiredParts?.filter(
					(p) => p.kind === 'outfit' && p.status === 'ready',
				) ?? [])
	const revision = asset?.revision ?? 0
	const { rows: assetCandidates } = useCandidates(
		workId,
		revisit && asset ? assetId : undefined,
	)
	const candidates = assetCandidates.filter(
		(c) => revision === undefined || c.targetRevision === revision,
	)
	const draft = useReviewDraft(
		{
			workId,
			kind: 'review',
			ownerId: assetId ?? 'characters',
			baseRevision: revision,
			partId: part?.partId,
		},
		{},
	)
	const visualDraft = draft.content?.visual
	const extra = visualDraft?.extra ?? ''
	const patchVisual = (patch: Partial<NonNullable<DraftContent['visual']>>) =>
		draft.change((prev) => ({
			visual: {
				...prev.visual,
				assetId,
				...patch,
			},
		}))
	const write = (nextExtra: string) => patchVisual({ extra: nextExtra })
	const changeTags = (nextTags: string[]) => patchVisual({ tags: nextTags })
	const [editing, setEditing] = useState(false)
	const [zoom, setZoom] = useState<{ url: string; text: string }>()
	const [tag, setTag] = useState('')
	const [addingTag, setAddingTag] = useState(false)
	const [feedbackOpen, setFeedbackOpen] = useState(false)
	const [redrawing, setRedrawing] = useState<string>()
	const label = style
		? (active?.name ?? t('自由创作'))
		: (look?.label ?? t('主要角色'))
	const options = (revisit ? candidates : (part?.candidates ?? [])).filter(
		(x) => x.cachePath,
	)
	const current = asset?.cachePath
	const showCurrentAside = !!current && !active && options.length > 0
	const values = active
		? cards
		: [
				...options.map((c) => ({
					id: c.candidateId,
					url: thumbnail(c.cachePath ?? ''),
				})),
				...(current && !showCurrentAside
					? [{ id: '', url: thumbnail(current) }]
					: []),
			]
	const candidate =
		draft.content?.visual?.candidateId ??
		(!revisit && options.length ? options[0].candidateId : undefined)
	const selectedCandidate = part?.candidates.find(
		(c) => c.candidateId === candidate,
	)
	const note = selectedCandidate?.note
	const inspection = selectedCandidate?.inspection ?? part?.inspection
	const description =
		visualDraft?.notes ??
		(style
			? active?.userDescription ||
				active?.generatedDescription ||
				book.bible.style[0]?.description ||
				''
			: (look?.outfit?.description ?? ''))
	const tags =
		visualDraft?.tags ??
		active?.negativePrompts ??
		(style ? book.bible.style[0]?.negativePrompts : undefined) ??
		[]
	const ready = !!draft.content && !draft.busy
	const heading = style
		? revisit
			? t('回看画风')
			: t('画风审阅')
		: revisit
			? t('回看主要角色')
			: t('主要角色审阅')
	const focus = {
		kind: style ? ('style' as const) : ('asset' as const),
		id: assetId,
		assetId,
		label,
		objectRevision: revision,
	}
	const discuss = () =>
		open({
			workId,
			role: 'painter',
			anchorKind: style ? 'style' : 'character',
			anchorId: style ? workId : look?.owner?.id,
			focus,
			decisionRef: ref,
		})
	function accept() {
		if (!ref) return
		void draft.run(async () => {
			await draft.flush()
			await resolve(
				ref,
				candidate
					? { assetId, candidateId: candidate, styleRef: part?.styleRef }
					: undefined,
			)
			const next = waiting.find((p) => p !== part)?.decisionRef
			if (next)
				navigate('/review/characters', {
					replace: true,
					state: { review: next },
				})
			else back()
		})
	}
	// 每套造型沿用各自页面里已选的候选，没动过的取推荐的第一张。
	function acceptAll() {
		void draft.run(async () => {
			await draft.flush()
			for (const p of waiting) {
				if (!p.decisionRef) continue
				const id = p.target.id
				const saved = await call('crew.draft.get', {
					workId,
					kind: 'review',
					ownerId: id,
					baseRevision:
						book.assets.find((a) => a.assetId === id)?.revision ?? 0,
					partId: p.partId,
				})
				const candidateId =
					saved.draft?.content.visual?.candidateId ??
					p.candidates.find((c) => c.cachePath)?.candidateId
				await resolve(
					p.decisionRef,
					candidateId
						? { assetId: id, candidateId, styleRef: p.styleRef }
						: undefined,
				)
			}
			back()
		})
	}
	function feedback() {
		void draft.run(async () => {
			const reason = [
				description,
				...tags.map((tag) => t('避免：{{tag}}', { tag })),
				extra,
			]
				.filter(Boolean)
				.join('\n')
			await draft.flush()
			if (ref?.allowedActions.includes('return')) {
				await resolve(ref, undefined, 'return', reason)
				back()
			} else
				navigate('/redraw', {
					state: { assetId, candidateId: candidate, reason },
				})
		})
	}
	// 没画出来的这张不用再填意见、看影响，直接交给画师。
	function redraw() {
		void draft.run(async () => {
			await draft.flush()
			const input = {
				workId,
				actionKind: 'batch_redraw' as const,
				targets: [assetId],
				count: 1,
				reason: description || t('上次没有画出来，请重新画。'),
			}
			const { previewRef } = await call('crew.rework.preview', input)
			await call('crew.rework.propose', { ...input, previewRef, start: true })
			setRedrawing(assetId)
		})
	}
	function store() {
		const styleRef = asset?.currentContent
		if (!styleRef) return
		void draft.run(async () => {
			await call('styleLibrary.createFromWork', {
				workId,
				styleRef,
				name: title,
			})
			toast(t('已存入画风库'))
			refresh()
		})
	}
	return (
		<WorkbenchPage
			testId="visual"
			title={heading}
			context={title}
			onBack={back}
			backLabel={t('返回制作台')}
			actions={
				assetId && (
					<div className={s.headerActions}>
						<IconButton
							label={t('跟画师说')}
							size="header"
							icon={MessageCircle}
							onClick={discuss}
						/>
						{active ? (
							<Button
								variant="primary"
								icon={Check}
								disabled={!ready}
								onClick={() =>
									void draft.run(async () => {
										await call('styleLibrary.selectForWork', {
											workId,
											styleId: active.id,
										})
										toast(t('已设为制作参考'))
									})
								}
							>
								{t('使用此参考')}
							</Button>
						) : revisit ? (
							!draft.impact && (
								<Button
									variant="primary"
									icon={Check}
									disabled={!ready || (!candidate && !draft.draftId)}
									onClick={draft.inspect}
								>
									{t('查看影响')}
								</Button>
							)
						) : (
							<>
								{waiting.length > 1 && (
									<Button
										icon={CheckCheck}
										disabled={!ready}
										onClick={acceptAll}
									>
										{t('全部采用（{{count}}）', { count: waiting.length })}
									</Button>
								)}
								<Button
									variant="primary"
									icon={Check}
									disabled={!ready || !ref || part?.status !== 'ready'}
									onClick={accept}
								>
									{style ? t('确认画风') : t('采用造型')}
								</Button>
							</>
						)}
					</div>
				)
			}
		>
			<Pane width={style ? 280 : 240} padding="compact" scroll={false}>
				<ScrollArea className={s.directory} fade>
					{aside}
					{!style && assetId && (
						<section className={s.references}>
							<h3>{t('参考资料')}</h3>
							<References
								key={assetId}
								workId={workId}
								assetId={assetId}
								revision={asset?.revision}
								forLook
							/>
						</section>
					)}
					{showCurrentAside && (
						<section className={s.references}>
							<h3>{t('当前图')}</h3>
							<Tile
								variant={style ? 'scene' : 'look'}
								fit="contain"
								src={thumbnail(current)}
								alt={t('当前图')}
								onClick={() =>
									setZoom({ url: thumbnail(current), text: t('当前图') })
								}
							/>
						</section>
					)}
				</ScrollArea>
				{assetId &&
					((ref && data.item) ||
						draft.draftId ||
						(style && revisit && !active && asset?.currentContent)) && (
						<div className={s.sideActions}>
							<ProposalLink decision={ref} item={data.item} draft={draft} />
							{style && revisit && !active && asset?.currentContent && (
								<Button
									icon={BookmarkPlus}
									variant="ghost"
									disabled={draft.busy}
									onClick={store}
								>
									{t('存入画风库')}
								</Button>
							)}
							{draft.draftId && (
								<Button
									variant="ghost"
									icon={RotateCcw}
									disabled={draft.busy}
									onClick={() => void draft.run(draft.clear)}
								>
									{t('放弃修改')}
								</Button>
							)}
						</div>
					)}
			</Pane>
			<Pane>
				<ReadingColumn
					width={style ? 880 : 820}
					className={style ? s.styleReview : s.castReview}
				>
					{!assetId ? (
						<span className={s.muted}>{t('等待造型交付')}</span>
					) : (
						<>
							<div className={s.profile}>
								<div className={s.head}>
									<h2 className={s.flex}>
										{style ? (active?.name ?? title) : label}
									</h2>
									{style && (
										<StatusTag tone={active ? 'active' : 'neutral'}>
											{active
												? t('参考：画风库 · {{name}}', { name: active.name })
												: t('自由创作')}
										</StatusTag>
									)}
								</div>
								{!style &&
									(look?.owner?.identity ||
										look?.owner?.appearance?.description) && (
										<div>
											{look?.owner?.identity && (
												<KvRow label={t('身份')} align="start">
													{look.owner.identity}
												</KvRow>
											)}
											{look?.owner?.appearance?.description && (
												<KvRow label={t('外貌')} align="start">
													{look.owner.appearance.description}
												</KvRow>
											)}
										</div>
									)}
							</div>
							<div className={style ? s.sampleGroup : s.candidateGroup}>
								{!style && <h3>{t('造型候选')}</h3>}
								{!style && !values.length && (
									<div className={s.head}>
										<p className={s.note}>
											{redrawing === assetId
												? t('画师正在画，画好会出现在这里。')
												: t('这套造型还没画出来。')}
										</p>
										<Button
											variant="primary"
											icon={Brush}
											disabled={!ready || redrawing === assetId}
											onClick={redraw}
										>
											{t('重新画')}
										</Button>
									</div>
								)}
								<TileGrid
									cell={style ? 'scene' : 'portrait'}
									className={
										style
											? values.length > 1
												? s.samples
												: s.sample
											: s.candidates
									}
								>
									{values.map(({ id, url }, i) => {
										const text = id
											? t('候选 {{n}}', { n: i + 1 })
											: t('当前图')
										return (
											<Tile
												key={id}
												variant={style ? 'scene' : 'portrait'}
												src={url}
												alt={text}
												fit={style ? 'cover' : 'contain'}
												ariaLabel={text}
												caption={
													style ? undefined : (
														<span className={s.caption}>{text}</span>
													)
												}
												actions={
													<TileActions>
														<IconButton
															icon={ZoomIn}
															size="sm"
															variant="secondary"
															label={t('查看大图')}
															onClick={() => setZoom({ url, text })}
														/>
													</TileActions>
												}
												selected={
													!active && (id ? id === candidate : !candidate)
												}
												onClick={
													active || !id
														? () => setZoom({ url, text })
														: ready
															? () => patchVisual({ candidateId: id })
															: undefined
												}
											/>
										)
									})}
								</TileGrid>
							</div>
							<ImageLightbox
								open={Boolean(zoom)}
								src={zoom?.url ?? ''}
								alt={zoom?.text ?? ''}
								onClose={() => setZoom(undefined)}
							/>
							{draft.impact && (
								<Impact
									draft={draft}
									scope={draft.impact}
									data={data}
									done={back}
								/>
							)}
							{style ? (
								<>
									<section className={s.artSection}>
										<div className={s.head}>
											<h3>{t('画风描述')}</h3>
											<IconButton
												label={editing ? t('完成') : t('编辑描述')}
												icon={editing ? Check : Pencil}
												onClick={() => setEditing(!editing)}
												disabled={!ready}
											/>
										</div>
										{editing ? (
											<Textarea
												value={description}
												disabled={!ready}
												aria-label={t('描述')}
												onChange={(notes) => patchVisual({ notes })}
											/>
										) : (
											<Button
												variant="unstyled"
												className={s.description}
												onClick={() => setEditing(true)}
												disabled={!ready}
											>
												{description || t('添加画面描述')}
											</Button>
										)}
									</section>
									<section className={s.artSection}>
										<h3>{t('不要的写法')}</h3>
										<div className={s.lineup}>
											{tags.map((x) => (
												<Chip
													key={x}
													onClick={() =>
														changeTags(tags.filter((token) => token !== x))
													}
												>
													{x}
													<X size={12} strokeWidth={1.8} aria-hidden="true" />
												</Chip>
											))}
											{addingTag ? (
												<>
													<TextInput
														value={tag}
														onChange={setTag}
														aria-label={t('排除词')}
														placeholder={t('排除词')}
													/>
													<Button
														disabled={!tag.trim() || tags.includes(tag.trim())}
														onClick={() => {
															changeTags([...tags, tag.trim()])
															setTag('')
															setAddingTag(false)
														}}
													>
														{t('添加')}
													</Button>
													<IconButton
														icon={X}
														size="sm"
														label={t('取消')}
														onClick={() => {
															setTag('')
															setAddingTag(false)
														}}
													/>
												</>
											) : (
												<Chip onClick={() => setAddingTag(true)}>
													<Plus
														size={12}
														strokeWidth={1.8}
														aria-hidden="true"
													/>
													{t('添加排除词')}
												</Chip>
											)}
										</div>
									</section>
									{feedbackOpen ? (
										<div className={s.editRow}>
											<div className={s.flex}>
												<TextInput
													aria-label={t('修改意见')}
													placeholder={t('修改意见')}
													value={extra}
													onChange={write}
												/>
											</div>
											<Button
												disabled={
													!ready || (!description.trim() && !extra.trim())
												}
												onClick={feedback}
											>
												{t('带意见重出候选')}
											</Button>
											<Button
												variant="ghost"
												onClick={() => setFeedbackOpen(false)}
											>
												{t('取消')}
											</Button>
										</div>
									) : (
										<div className={s.lineup}>
											<Button
												icon={Brush}
												disabled={!ready}
												onClick={() => setFeedbackOpen(true)}
											>
												{t('带意见重出候选')}
											</Button>
										</div>
									)}
								</>
							) : (
								<div className={s.artSection}>
									<div>
										<KvRow label={t('造型说明')}>
											{editing ? (
												<div className={s.lineup}>
													<div className={s.flex}>
														<Textarea
															value={description}
															disabled={!ready}
															aria-label={t('描述')}
															onChange={(notes) => patchVisual({ notes })}
														/>
													</div>
													<IconButton
														label={t('完成')}
														icon={Check}
														onClick={() => setEditing(false)}
														disabled={!ready}
													/>
												</div>
											) : (
												<div className={s.head}>
													<Button
														variant="unstyled"
														className={s.description}
														onClick={() => setEditing(true)}
														disabled={!ready}
													>
														{description || t('添加画面描述')}
													</Button>
													<IconButton
														label={t('编辑描述')}
														icon={Pencil}
														onClick={() => setEditing(true)}
														disabled={!ready}
													/>
												</div>
											)}
										</KvRow>
										{values.length > 0 && (
											<KvRow label={t('美术监修')}>
												<div className={s.head}>
													<StatusWord
														tone={
															inspection === 'passed'
																? 'success'
																: inspection === 'failed'
																	? 'danger'
																	: 'neutral'
														}
													>
														{inspection === 'passed'
															? t('已通过')
															: inspection === 'failed'
																? t('未通过')
																: inspection === 'skipped'
																	? t('已跳过')
																	: t('待确认')}
													</StatusWord>
													<div className={s.lineup}>
														{!feedbackOpen && (
															<Button
																variant={
																	candidate && asset ? 'ghost' : 'secondary'
																}
																icon={Brush}
																disabled={!ready}
																onClick={() => setFeedbackOpen(true)}
															>
																{t('带意见重出候选')}
															</Button>
														)}
														{candidate && asset && (
															<Button
																icon={Pencil}
																disabled={!ready}
																onClick={() =>
																	void draft.run(async () => {
																		await draft.flush()
																		navigate('/redraw', {
																			state: {
																				assetId,
																				candidateId: candidate,
																				reason: extra,
																			},
																		})
																	})
																}
															>
																{t('基于这张修改')}
															</Button>
														)}
													</div>
												</div>
												{note && <p className={s.note}>{note}</p>}
											</KvRow>
										)}
									</div>
									{feedbackOpen && (
										<div className={s.editRow}>
											<div className={s.flex}>
												<TextInput
													aria-label={t('修改意见')}
													placeholder={t('修改意见')}
													value={extra}
													onChange={write}
												/>
											</div>
											<Button
												disabled={
													!ready || (!description.trim() && !extra.trim())
												}
												onClick={feedback}
											>
												{t('带意见重出候选')}
											</Button>
											<Button
												variant="ghost"
												onClick={() => setFeedbackOpen(false)}
											>
												{t('取消')}
											</Button>
										</div>
									)}
								</div>
							)}
						</>
					)}
				</ReadingColumn>
			</Pane>
		</WorkbenchPage>
	)
}
