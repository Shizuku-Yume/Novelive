import { Chip } from '../../../components/Card'
import { formatChapterLabel } from '../../../format/chapter'
import { scoped } from '../../../i18n'
import type { ControlChapter } from './control-types'
import { progressText } from './EndOverlays'

const t = scoped('player')

export function ChaptersScreen({
	chapters,
	chapterThumbs,
	onChapter,
	close,
}: {
	chapters: ControlChapter[]
	chapterThumbs: Record<string, string>
	onChapter(chapterId: string): void
	close(): void
}) {
	if (!chapters.length) return <p>{t('暂无章节')}</p>
	return (
		<div className="nl-chapter-list">
			{chapters.map((chapter, index) => (
				<button
					key={chapter.chapterId}
					type="button"
					disabled={!chapter.published}
					onClick={() => {
						onChapter(chapter.chapterId)
						close()
					}}
					className="nl-chapter-row"
				>
					{chapterThumbs[chapter.chapterId] ? (
						<img
							className="nl-chapter-thumb"
							src={chapterThumbs[chapter.chapterId]}
							width={112}
							height={63}
							alt=""
						/>
					) : (
						<span
							className={`nl-chapter-thumb nl-chapter-thumb-${index % 4}`}
							data-dim={!chapter.published || undefined}
							aria-hidden="true"
						>
							<span className="nl-chapter-thumb-badge">{index + 1}</span>
						</span>
					)}
					<span className="nl-chapter-text">
						<span className="nl-chapter-title">
							{formatChapterLabel({
								index: index + 1,
								title: chapter.title,
							})}
						</span>
						<span className="nl-chapter-meta">
							{chapter.published ? t('已发布') : progressText(chapter.progress)}
							{chapter.read && <Chip>{t('已读')}</Chip>}
						</span>
					</span>
				</button>
			))}
		</div>
	)
}
