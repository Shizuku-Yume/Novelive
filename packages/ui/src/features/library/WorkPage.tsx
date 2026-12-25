import { Clapperboard, Play, Share2 } from 'lucide-react'
import { useEffect, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { Navigate, useNavigate } from 'react-router-dom'
import { chapterPrefix } from '../../format/chapter'
import { humanizeError } from '../../format/errors'
import {
	Button,
	Card,
	ErrorNotice,
	IconButton,
	ListRow,
	Skeleton,
	StandardPage,
	StatusWord,
	WorkCover,
} from '../../kit'
import { StoryLink } from '../story'
import { projectDetails } from './books'
import type { LibrarySelection } from './Library'
import s from './WorkPage.module.css'

/** 作品页只管读和玩；改内容的入口都在侧栏「编辑」里。 */
export function WorkPage({
	selectedWork,
	back,
}: {
	selectedWork?: LibrarySelection
	back: () => void
}) {
	return selectedWork && !selectedWork.imported ? (
		<Overview key={selectedWork.workId} work={selectedWork} back={back} />
	) : (
		<Navigate to="/" replace />
	)
}

function Overview({
	work,
	back,
}: {
	work: LibrarySelection
	back: () => void
}) {
	const { t } = useTranslation('library')
	const navigate = useNavigate()
	const { workId, published } = work
	const [data, set] = useState<Awaited<ReturnType<typeof projectDetails>>>()
	const [error, fail] = useState<string>()
	useEffect(() => {
		// 又发布了一章就重读目录。
		void published
		let live = true
		projectDetails(workId).then(
			(value) => {
				if (!live) return
				set(value)
				fail(undefined)
			},
			(cause) => {
				if (live) fail(humanizeError(cause).message)
			},
		)
		return () => {
			live = false
		}
	}, [workId, published])
	const play = (chapterId?: string) =>
		navigate('/player', { state: { player: { workId, chapterId } } })
	const playable = data?.chapters.some((c) => c.playable)
	const numbered = !data?.chapters.some((c) => chapterPrefix.test(c.title))
	return (
		<StandardPage
			title={work.title}
			parentLabel={t('书库')}
			onBack={back}
			testId="work-page"
			actions={
				<Button
					icon={Share2}
					variant="ghost"
					onClick={() => navigate('/export', { state: { from: '/work' } })}
				>
					{t('导出与分享')}
				</Button>
			}
		>
			{error && <ErrorNotice error={{ message: error }} />}
			{!data ? (
				!error && <Skeleton />
			) : (
				<>
					<section className={s.hero}>
						<div className={s.cover}>
							<WorkCover
								seed={workId}
								title={work.title}
								coverUrl={work.coverUrl}
							/>
						</div>
						<div className={s.about}>
							{work.volumeTitle && work.volumeTitle !== work.title && (
								<span className={s.meta}>{work.volumeTitle}</span>
							)}
							<p className={s.excerpt}>{data.excerpt || t('暂无简介')}</p>
							<p className={`${s.meta} tabular-nums`}>
								{[
									t('{{count}} 章可游玩', {
										count: data.chapters.filter((c) => c.playable).length,
									}),
									data.progressCorrupt
										? t('存档已损坏。进入播放器后可备份并重建。')
										: data.last
											? t('最近阅读 · {{title}}', { title: data.last.title })
											: t('尚未阅读'),
								].join(' · ')}
							</p>
							<div className={s.actions}>
								{playable ? (
									<>
										<Button
											variant="primary"
											icon={Play}
											onClick={() => play()}
										>
											{data.last ? t('继续游玩') : t('开始游玩')}
										</Button>
										<StoryLink workId={workId} variant="secondary" size="md" />
									</>
								) : (
									<Button
										variant="primary"
										icon={Clapperboard}
										onClick={() => navigate('/studio')}
									>
										{t('去制作台')}
									</Button>
								)}
							</div>
						</div>
					</section>
					<section className={s.chapters}>
						<h2>{t('章节')}</h2>
						<Card padding="compact">
							{data.chapters.map((chapter, index) => (
								<ListRow
									key={chapter.chapterId}
									className={s.chapter}
									leading={
										numbered && (
											<span className={s.meta}>
												{t('第 {{index}} 章', {
													ns: 'format',
													index: index + 1,
												})}
											</span>
										)
									}
									title={chapter.title}
									trailing={
										chapter.playable ? (
											<>
												{data.readChapters.has(chapter.chapterId) && (
													<span className={s.meta}>{t('已读')}</span>
												)}
												<IconButton
													icon={Play}
													size="sm"
													label={t('游玩「{{title}}」', {
														title: chapter.title,
													})}
													onClick={() => play(chapter.chapterId)}
												/>
											</>
										) : (
											<StatusWord tone="neutral">{t('未发布')}</StatusWord>
										)
									}
								/>
							))}
						</Card>
					</section>
				</>
			)}
		</StandardPage>
	)
}
