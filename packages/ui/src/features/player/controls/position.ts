import type { CompiledScene } from '@novelive/format/script'
import type {
	PlaybackMode,
	SentenceRef,
	WorkProgress,
} from '@novelive/player/contract'

/** 按完整目录判断，不能只看「没有下一可玩章」：中间也可能有仅目录章。 */
export function isWorkFinale(
	chapters: readonly { chapterId: string; published: boolean }[],
	current: { chapterId: string; mode: PlaybackMode; draft: boolean },
	playtest: boolean,
) {
	return (
		!playtest &&
		!current.draft &&
		current.mode === 'main' &&
		chapters.at(-1)?.chapterId === current.chapterId &&
		chapters.every((chapter) => chapter.published)
	)
}

export function restoredChapterMode(
	progress: WorkProgress,
	chapterId: string,
): PlaybackMode {
	return progress.mainline?.chapterId !== chapterId &&
		progress.read.some((position) => position.chapterId === chapterId)
		? 'reread'
		: 'main'
}

export function containsSentence(
	scenes: readonly CompiledScene[],
	position: SentenceRef,
) {
	return scenes.some(
		({ scene, beats }) =>
			scene.id === position.sceneId &&
			beats.some((beat) => beat.line?.id === position.sentenceId),
	)
}
