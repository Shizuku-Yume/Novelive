import type { Project } from './document'

export interface ChapterState {
	status: string
	published: boolean
	participates: boolean
}

export function chapterStates(project: Project, workId: string) {
	return new Map<string, ChapterState>(
		project.database
			.prepare(
				'SELECT chapter_id, status, published, participates_in_adaptation FROM chapter WHERE work_id = ?',
			)
			.all(workId)
			.map(({ chapter_id, status, published, participates_in_adaptation }) => [
				String(chapter_id),
				{
					status: String(status),
					published: Number(published) === 1,
					participates: Boolean(participates_in_adaptation),
				},
			]),
	)
}

export function isChapterPublished(
	states: Map<string, ChapterState>,
	chapterId: string,
	hasScenes: boolean,
) {
	return states.size === 0
		? hasScenes
		: (states.get(chapterId)?.published ?? false)
}
