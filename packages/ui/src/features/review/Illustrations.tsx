import type { IllustratedSource } from '@novelive/creator/contract'
import { Check, CheckCheck, Expand, Pencil, RotateCcw, X } from 'lucide-react'
import { useEffect, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { display } from '../../format/display'
import { useJob } from '../../hooks/useJob'
import { msg } from '../../i18n'
import {
	Button,
	IconButton,
	ImageLightbox,
	KvRow,
	Pane,
	RoleAvatar,
	TextInput,
	Tile,
	TileActions,
	TileGrid,
	WorkbenchPage,
	ZoomImage,
} from '../../kit'
import { thumbnail } from '../studio'
import {
	type ReviewData,
	type ReviewProps,
	resolve,
	useReviewDraft,
} from './api'
import { Impact, type ImpactChoice } from './Impact'
import { ProposalLink, ReturnForRevision } from './ProposalLink'
import { References } from './References'
import s from './Review.module.css'

const unclassified = msg('未分类')

type Choice = Pick<
	IllustratedSource,
	'keep' | 'illustrationId' | 'category' | 'note'
>
function useIllustrations(data: ReviewData) {
	const { t } = useTranslation('review')
	const rows = data.canvas.illustrations
	const [unreadable, setUnreadable] = useState(new Set<string>())
	const { fail } = useJob()
	useEffect(() => {
		let live = true
		const readable = (url: string) => {
			const { promise, resolve } = Promise.withResolvers<boolean>()
			const img = new Image()
			img.onload = () => resolve(true)
			img.onerror = () => resolve(false)
			img.src = url
			return promise
		}
		const check = async () => {
			const failed = new Set<string>()
			await Promise.all(
				(rows ?? []).map(async ({ illustrationId, cachePath }) => {
					if (!cachePath || !(await readable(thumbnail(cachePath))))
						failed.add(illustrationId)
				}),
			)
			if (live) setUnreadable(failed)
		}
		void check().catch(fail)
		return () => {
			live = false
		}
	}, [rows, fail])
	return (rows ?? []).map((row, i) => {
		const id = row.illustrationId
		const url = row.cachePath && thumbnail(row.cachePath)
		const chapter = data.shape.chapters.find(
			(c) => c.chapterId === row.chapterId,
		)
		const volume = data.shape.volumes.find((v) => v.volumeId === row.volumeId)
		return {
			row,
			id,
			url,
			label: t('插图 {{n}}', { n: i + 1 }),
			chapter: [volume?.title, chapter?.title ?? row.chapterTitle]
				.filter(Boolean)
				.join(' · '),
			unreadable: unreadable.has(id),
		}
	})
}

type SourceImage = ReturnType<typeof useIllustrations>[number]

export function IllustrationGrid({ data }: Pick<ReviewProps, 'data'>) {
	const { t } = useTranslation('review')
	const images = useIllustrations(data)
	const [image, preview] = useState<SourceImage>()
	return (
		<TileGrid cell="portrait" gap="lg">
			{images.map((photo) => (
				<Tile
					key={photo.id}
					variant="portrait"
					fit="contain"
					testId="source-image"
					src={photo.url}
					alt={photo.unreadable ? t('无法读取插图') : photo.label}
					caption={display(photo.row.note, photo.label)}
					invalid={photo.unreadable}
					onClick={photo.url ? () => preview(photo) : undefined}
				/>
			))}
			<ImageLightbox
				open={!!image}
				src={image?.url ?? ''}
				alt={image?.label ?? ''}
				onClose={() => preview(undefined)}
			/>
		</TileGrid>
	)
}
export function Illustrations({ data, workId, title, back }: ReviewProps) {
	const { t } = useTranslation('review')
	const { canvas, item, revisit } = data
	const rows = canvas.illustrations ?? []
	const ref = item?.decisionRef
	const images = useIllustrations(data)
	const { character, location } = data.book.bible
	const names = new Map(
		[...character, ...location].map(({ id, name }) => [id, name]),
	)
	const depicted = (row: IllustratedSource) =>
		(row.subjects ?? []).flatMap(({ id }) => names.get(id) ?? []).join(t('、'))
	const [selectedId, select] = useState<string>()
	const [expanded, expand] = useState(false)
	const [editing, edit] = useState(false)
	const recommended = rows.filter(
		(row) => row.screenedBy === 'archivist' && row.keep,
	).length
	const screened =
		rows.length > 0 && rows.every((row) => row.screenedBy === 'archivist')
	const [impactChoice, setImpactChoice] = useState<ImpactChoice>('finish_old')
	const draft = useReviewDraft(
		{
			workId,
			kind: 'review',
			ownerId: 'illustrations',
			baseRevision: ref?.resultRevision ?? canvas.planRevision ?? 1,
			partId: item?.partId,
		},
		{},
	)
	const choices = rows.map((x) => {
		const saved = draft.content?.illustrations?.find(
			(c) => c.illustrationId === x.illustrationId,
		)
		return {
			illustrationId: x.illustrationId,
			keep: saved?.selected ?? x.keep,
			category: saved?.category ?? x.category,
			note: saved?.note ?? x.note,
		}
	})
	const selected = choices.filter((x) => x.keep).length
	const focus = images.find((img) => img.id === selectedId) ?? images[0]
	const current = choices.find((c) => c.illustrationId === focus?.id)
	const isUnclassified = current?.category === unclassified
	function categoryLabel(category: string) {
		switch (category) {
			case 'character':
				return t('角色参考')
			case 'location':
				return t('地点参考')
			case 'cg':
				return t('CG 插画')
			case 'style':
				return t('画风参考')
			case 'other':
				return t('其他参考')
			default:
				return category
		}
	}
	function update(list: Choice[]) {
		draft.change({
			illustrations: list.map(({ illustrationId, keep, category, note }) => ({
				illustrationId,
				selected: keep,
				category,
				note,
			})),
		})
	}
	const change = (choice: Choice) =>
		update(
			choices.map((c) =>
				c.illustrationId === choice.illustrationId ? choice : c,
			),
		)
	function confirm() {
		if (!ref) return
		void draft.run(async () => {
			await draft.flush()
			await resolve(ref, {
				illustrations: choices.map((c) => ({
					...c,
					use: c.keep ? t('制作参考') : t('不采用'),
				})),
			})
			back()
		})
	}
	function inspect(id: string, modify: boolean) {
		select(id)
		expand(true)
		edit(modify)
	}
	function renderEntry(photo: SourceImage) {
		const { id, url, label, row } = photo
		const choice = choices.find((c) => c.illustrationId === id) ?? row
		const note = display(choice.note, label)
		return (
			<div key={id} className={s.plate}>
				<Tile
					variant="portrait"
					fit="contain"
					testId="source-image"
					src={url}
					alt={photo.unreadable ? t('无法读取插图') : label}
					ariaLabel={label}
					invalid={photo.unreadable}
					actions={
						<>
							{!choice.keep && (
								<span className={s.dropped}>
									<span>
										<X size={14} strokeWidth={1.8} aria-hidden="true" />
									</span>
								</span>
							)}
							<TileActions>
								<IconButton
									icon={Pencil}
									size="sm"
									variant="secondary"
									disabled={!draft.content}
									label={t('分类与说明')}
									onClick={() => inspect(id, true)}
								/>
								<IconButton
									icon={Expand}
									size="sm"
									variant="secondary"
									label={t('查看详情')}
									onClick={() => inspect(id, false)}
								/>
							</TileActions>
						</>
					}
					onClick={
						draft.content
							? () => {
									select(id)
									edit(false)
									change({ ...choice, keep: !choice.keep })
								}
							: undefined
					}
				/>
				<strong>{note}</strong>
				{depicted(row) && <span>{depicted(row)}</span>}
				<span className={s.muted}>{photo.chapter}</span>
				<span className={s.muted}>
					{!row.screenedBy && <>{t('待核对')} · </>}
					{choice.keep ? t('保留') : t('排除')}
					{choice.category && choice.category !== unclassified && (
						<> · {display(categoryLabel(choice.category), t('未分类'))}</>
					)}
					{row.sceneIds.length > 0 &&
						t(' · 使用 {{count}} 场', { count: row.sceneIds.length })}
				</span>
			</div>
		)
	}
	return (
		<WorkbenchPage
			title={revisit ? t('回看插图') : t('筛选插图')}
			context={t('{{title}} · 原书插图 {{count}} 张', {
				title,
				count: rows.length,
			})}
			onBack={back}
			backLabel={t('返回制作台')}
			testId="illustrations"
			actions={
				<div className={s.headerActions}>
					{!revisit && ref && (
						<ReturnForRevision decision={ref} draft={draft} back={back} />
					)}
					{rows.length > 0 &&
						(revisit && draft.impact ? (
							<Button
								variant="primary"
								icon={Check}
								disabled={draft.busy || !draft.impact.diff.length}
								onClick={() =>
									void draft.run(async () => {
										await draft.submit(
											false,
											draft.impact?.affectedTasks.length
												? impactChoice
												: undefined,
										)
										back()
									})
								}
							>
								{t('应用修改')}
							</Button>
						) : (
							<Button
								variant="primary"
								icon={Check}
								disabled={
									draft.busy ||
									!draft.content ||
									(revisit ? !draft.draftId : !ref)
								}
								onClick={revisit ? draft.inspect : confirm}
							>
								{revisit ? t('查看影响') : t('确认取舍')}
							</Button>
						))}
				</div>
			}
		>
			<Pane>
				<div className={s.gallery}>
					<div className={s.summary}>
						<div className={s.lineup}>
							<RoleAvatar role={'archivist' as const} size="md" />
							<div className={s.summaryInfo}>
								<h2>{screened ? t('资料员建议') : t('原书插图')}</h2>
								{screened && (
									<span className={s.muted}>
										{t('建议保留 {{count}} 张原图，作为制作参考。', {
											count: recommended,
										})}
									</span>
								)}
							</div>
						</div>
						<div className={s.lineup}>
							<strong>{t('保留 {{count}} 张', { count: selected })}</strong>
							<span className={s.muted}>
								{t('排除 {{count}} 张', { count: rows.length - selected })}
							</span>
							{rows.length > 0 && (
								<Button
									variant="ghost"
									icon={CheckCheck}
									disabled={!draft.content}
									onClick={() =>
										update(
											choices.map((c) => ({
												...c,
												keep: selected !== rows.length,
											})),
										)
									}
								>
									{selected === rows.length ? t('取消全选') : t('全选')}
								</Button>
							)}
							<References
								workId={workId}
								assetId="main_visual"
								revision={
									data.book.assets.find((a) => a.kind === 'style')?.revision
								}
							/>
						</div>
						{(ref || draft.draftId) && (
							<div className={s.lineup}>
								<ProposalLink decision={ref} item={data.item} draft={draft} />
								{draft.draftId && (
									<Button
										variant="ghost"
										icon={RotateCcw}
										onClick={() => void draft.run(draft.clear)}
									>
										{t('放弃修改')}
									</Button>
								)}
							</div>
						)}
					</div>
					{draft.impact && (
						<Impact
							data={data}
							scope={draft.impact}
							draft={draft}
							done={back}
							inlineActions={false}
							choice={impactChoice}
							onChoiceChange={setImpactChoice}
						/>
					)}

					<TileGrid cell="portrait" gap="lg">
						{images.map(renderEntry)}
					</TileGrid>
				</div>
			</Pane>
			{focus && current && (
				<Pane width={320} className={expanded ? undefined : s.wideInspector}>
					<div className={s.stack}>
						<div className={s.head}>
							<h2 className={s.flex}>{display(current.note, focus.label)}</h2>
							{expanded && (
								<IconButton
									label={t('收起详情')}
									icon={X}
									onClick={() => {
										expand(false)
										edit(false)
									}}
								/>
							)}
						</div>
						{focus.url && (
							<ZoomImage src={focus.url} alt={focus.label} zoomable />
						)}
						{focus.unreadable && (
							<span className={s.note}>{t('无法读取插图')}</span>
						)}
						<div className={s.kvGroup}>
							{focus.chapter && (
								<KvRow label={t('原书出处')}>{focus.chapter}</KvRow>
							)}
							{depicted(focus.row) && (
								<KvRow label={t('画中人物')}>{depicted(focus.row)}</KvRow>
							)}
							{focus.row.screenedBy === 'archivist' && (
								<KvRow label={t('资料员建议')}>
									{focus.row.keep ? t('保留') : t('排除')}
								</KvRow>
							)}
							<KvRow label={t('当前选择')}>
								{current.keep ? t('保留') : t('排除')}
							</KvRow>
							<KvRow label={t('分类')}>
								{editing ? (
									<TextInput
										value={
											isUnclassified ? '' : categoryLabel(current.category)
										}
										aria-label={t('分类')}
										placeholder={isUnclassified ? t('未分类') : t('分类')}
										onChange={(category) => change({ ...current, category })}
									/>
								) : (
									display(
										isUnclassified ? '' : categoryLabel(current.category),
										t('未分类'),
									)
								)}
							</KvRow>
							{(editing || current.note) && (
								<KvRow label={t('说明')}>
									{editing ? (
										<TextInput
											value={current.note}
											aria-label={t('说明')}
											placeholder={t('说明')}
											onChange={(note) => change({ ...current, note })}
										/>
									) : (
										display(current.note)
									)}
								</KvRow>
							)}
						</div>
						{editing ? (
							<Button
								onClick={() => {
									edit(false)
									expand(false)
								}}
							>
								{t('完成')}
							</Button>
						) : (
							<Button
								icon={Pencil}
								disabled={!draft.content}
								onClick={() => inspect(focus.id, true)}
							>
								{t('分类与说明')}
							</Button>
						)}
					</div>
				</Pane>
			)}
		</WorkbenchPage>
	)
}
