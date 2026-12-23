import type { Release } from '@novelive/creator/contract'
import { ArrowUpRight, ChevronDown, ChevronRight } from 'lucide-react'
import { useState } from 'react'
import { useTranslation } from 'react-i18next'
import { formatBytes } from '../../format/bytes'
import { display } from '../../format/display'
import { Button, Card, ProgressMeter, StatusWord, WorkCover } from '../../kit'
import type { Preview, Warning } from './api'
import s from './Share.module.css'

function BookHeading({
	book,
	cover,
	player,
}: {
	book: Release
	cover?: string
	player?: boolean
}) {
	const { t } = useTranslation('share')
	const count = t('玩家可读 {{playable}} / {{total}} 章', {
		playable: book.playableCount,
		total: book.chapterCount,
	})
	return (
		<div className={s.inlineGroup}>
			<div className={player ? s.playerCover : s.cover}>
				<WorkCover
					compact
					seed={book.workId}
					title={book.title}
					coverUrl={book.coverRef ? cover : undefined}
				/>
			</div>
			<div className={s.bookInfo}>
				<h3>{book.title}</h3>
				<p>{count}</p>
				{player && (
					<ProgressMeter
						size="sm"
						value={book.playableCount}
						max={book.chapterCount}
						ariaLabel={count}
					/>
				)}
			</div>
			{!player && (
				<StatusWord>{t('版本 {{n}}', { n: book.version })}</StatusWord>
			)}
		</div>
	)
}

function Artwork({ books }: { books: Release[] }) {
	const { t, i18n } = useTranslation('share')
	const types = {
		sprite: t('立绘'),
		expression: t('表情'),
		background: t('背景'),
		cg: t('剧情插画'),
	}
	const count = new Intl.NumberFormat(i18n.language)
	return (
		<div className={s.stats}>
			{(Object.keys(types) as (keyof typeof types)[]).map((k) => {
				const stats = books.map((w) => w.assetStats[k])
				return (
					<div key={k}>
						<p>{types[k]}</p>
						<strong>
							{t('{{n}} 张', {
								n: count.format(stats.reduce((sum, v) => sum + v.count, 0)),
							})}
						</strong>
						{stats.some((v) => v.count > 0) && (
							<p>
								{formatBytes(
									stats.reduce((sum, v) => sum + v.bytes, 0),
									i18n.language,
								)}
							</p>
						)}
					</div>
				)
			})}
		</div>
	)
}

function Work({ book, cover }: { book: Release; cover?: string }) {
	const { t } = useTranslation('share')
	return (
		<section className={s.compact} data-testid="release">
			<BookHeading book={book} cover={cover} />
			{(['playable', 'directory_only'] as const).map((content) => {
				const rows = book.chapters.filter((ch) => ch.content === content)
				const label = content === 'playable' ? t('含正文') : t('仅目录')
				return (
					rows.length > 0 && (
						<details className={s.section} key={content}>
							<summary className={s.summary}>
								<ChevronRight
									className={s.chevron}
									size={14}
									strokeWidth={1.8}
									aria-hidden="true"
								/>
								<span className={s.grow}>{label}</span>
								<StatusWord>{t('{{n}} 章', { n: rows.length })}</StatusWord>
							</summary>
							<div className={s.index}>
								{rows.map((ch) => (
									<div
										key={ch.chapterId}
										className={s.chapter}
										data-testid="export-chapter"
									>
										<span>
											{ch.order + 1}　{ch.title}
										</span>
										<div className={s.flags}>
											{ch.placeholderIds.length > 0 && (
												<StatusWord tone="warning">{t('含占位图')}</StatusWord>
											)}
											{content === 'directory_only' && !ch.publicationId && (
												<span className={s.hint}>{t('未发布')}</span>
											)}
											<StatusWord
												tone={content === 'playable' ? 'accent' : 'neutral'}
											>
												{label}
											</StatusWord>
										</div>
									</div>
								))}
							</div>
						</details>
					)
				)
			})}
			{!!book.sourceEntries.length && (
				<p>{t('随包原文：{{n}} 个文件', { n: book.sourceEntries.length })}</p>
			)}
		</section>
	)
}

export function Manifest({
	preview,
	visit,
	chapterCount,
}: {
	preview: Preview
	visit: (w: Warning) => void
	chapterCount: number
}) {
	const { t } = useTranslation('share')
	const [all, setAll] = useState(false)
	const { library, manifest } = preview
	const names = {
		missing: t('素材缺失'),
		placeholder: t('占位图'),
		stale: t('素材已过期'),
	}
	const volumes = manifest.volumes
		.toSorted((a, b) => a.order - b.order)
		.map((v) => ({
			...v,
			works: v.works
				.toSorted((a, b) => a.order - b.order)
				.map((book) => ({
					...book,
					chapters: book.chapters.toSorted((a, b) => a.order - b.order),
				})),
		}))
	const books = volumes.flatMap((v) => v.works)
	const covers = new Map(library.map((w) => [w.workId, w.coverUrl]))
	return (
		<div className={s.package}>
			{manifest.warnings.length > 0 && (
				<Card className={s.sectionBody} padding="none">
					<h2>{t('导出前检查')}</h2>
					{manifest.warnings.map((w, i) => (
						<div
							key={[w.workId, w.chapterId, w.assetId, w.reason].join(':')}
							className={s.inlineGroup}
						>
							<StatusWord tone="warning">{names[w.reason]}</StatusWord>
							<Button
								variant="unstyled"
								className={s.warning}
								onClick={() => visit(w)}
							>
								<span>
									{display(w.title, t('查看第 {{n}} 项', { n: i + 1 }))}
								</span>
								<ArrowUpRight size={16} strokeWidth={1.8} aria-hidden="true" />
							</Button>
						</div>
					))}
				</Card>
			)}
			<Card className={s.sectionBody} padding="none">
				<div className={s.spread}>
					<h2>{t('作品包预览')}</h2>
					<span className={s.hint}>
						{t('{{books}} 部作品 · {{chapters}} 章', {
							books: books.length,
							chapters: chapterCount,
						})}
					</span>
				</div>
				{volumes.map((v) => (
					<section key={v.volumeId} className={s.volume}>
						<strong className={s.hint}>{v.title}</strong>
						{v.works.map((w) => (
							<Work key={w.workId} book={w} cover={covers.get(w.workId)} />
						))}
					</section>
				))}
				<div className={s.divider}>
					{books.length > 1 ? (
						<details className={s.section}>
							<summary className={s.previewToggle}>
								<h3>{t('画面素材')}</h3>
								<ChevronRight
									className={s.chevron}
									size={14}
									strokeWidth={1.8}
									aria-hidden="true"
								/>
							</summary>
							{books.map((book) => (
								<div key={book.workId} className={s.breakdown}>
									<strong className={s.hint}>{book.title}</strong>
									<Artwork books={[book]} />
								</div>
							))}
						</details>
					) : (
						<h3>{t('画面素材')}</h3>
					)}
					<Artwork books={books} />
				</div>
			</Card>
			<Card className={s.sectionBody} padding="none">
				<h2>
					<Button
						variant="unstyled"
						aria-expanded={all}
						className={s.previewToggle}
						onClick={() => setAll(!all)}
					>
						{t('玩家看到的样子')}
						<ChevronDown
							size={16}
							strokeWidth={1.8}
							aria-hidden="true"
							className={s.chevron}
						/>
					</Button>
				</h2>
				{books.map((w) => (
					<div className={s.player} key={w.workId}>
						<BookHeading book={w} cover={covers.get(w.workId)} player />
						<div className={s.sampleRows}>
							{w.chapters
								.filter(
									(c, i, rows) =>
										all ||
										i === 0 ||
										i === rows.length - 1 ||
										c.content !== rows[i - 1].content,
								)
								.map((c) => (
									<div className={s.spread} key={c.chapterId}>
										<span>
											{c.order + 1}　{c.title}
										</span>
										<StatusWord>
											{c.content === 'playable' ? t('可游玩') : t('尚不可游玩')}
										</StatusWord>
									</div>
								))}
						</div>
					</div>
				))}
			</Card>
		</div>
	)
}
