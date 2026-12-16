import { scoped } from '../../../i18n'
import { ChapterNav } from '../../../kit'
import type { PlayerControlsProps } from './control-types'
import { progressText } from './EndOverlays'

const t = scoped('player')

export function ChaptersScreen({
	chapters,
	workTitle,
	currentChapter,
	currentSceneId,
	chapterThumbs,
	onChapter,
	close,
}: Pick<
	PlayerControlsProps,
	'chapters' | 'workTitle' | 'currentChapter' | 'currentSceneId' | 'onChapter'
> & {
	chapterThumbs: Record<string, string>
	close(): void
}) {
	const scenes = currentChapter.scenes.flatMap(({ scene, beats }, index) => {
		const sentenceId = beats.find((beat) => beat.line?.type === 'text')?.line
			?.id
		return scene.id && sentenceId
			? [
					{
						sceneId: scene.id,
						sentenceId,
						title: scene.title,
						index: index + 1,
					},
				]
			: []
	})
	return (
		<ChapterNav
			height="auto"
			className="play-chapters"
			testId="play-chapters"
			activeChapterId={currentChapter.chapterId}
			activeSceneId={currentSceneId}
			volumes={[
				{
					volumeId: currentChapter.workId,
					title: workTitle ?? '',
					chapters: chapters.map((chapter) => ({
						chapterId: chapter.chapterId,
						title: chapter.title,
						scenes:
							chapter.chapterId === currentChapter.chapterId
								? scenes
								: undefined,
						excluded: !chapter.published,
						status: chapter.published
							? chapter.read
								? t('已读')
								: t('已发布')
							: progressText(chapter.progress),
					})),
				},
			]}
			emptyText={t('暂无章节')}
			onSelectChapter={(id) => {
				if (chapters.some((c) => c.chapterId === id && c.published)) {
					onChapter(id)
					close()
				}
			}}
			onSelectScene={(chapterId, sceneId) => {
				const scene = scenes.find((item) => item.sceneId === sceneId)
				if (!scene) return
				onChapter({ chapterId, sceneId, sentenceId: scene.sentenceId })
				close()
			}}
			renderExtra={({ chapterId }) =>
				chapterThumbs[chapterId] && (
					<img
						className="play-chapter-thumb"
						src={chapterThumbs[chapterId]}
						width={52}
						height={30}
						alt=""
					/>
				)
			}
		/>
	)
}
