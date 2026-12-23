import type { ResolvedBible } from '../../domain/bible'
import type { DomainProject } from '../../domain/project'
import { DomainScriptError, readChapterScripts } from '../../domain/script'
import { earlierDigests } from '../../domain/series'

const RECENT_CHAPTERS = 12

export async function earlierStory(
	project: DomainProject,
	ref: { workId: string; volumeId: string },
) {
	const story = await earlierDigests(project, ref)
	return story && `\n\n#### 前几卷剧情（只作背景，不写进本章）\n${story}`
}

/** 前几章开过口、设定集里没有的人。再出场时沿用原编号，立绘才接得上。 */
export async function earlierExtras(
	project: DomainProject,
	{
		workId,
		volumeId,
		chapterId,
	}: Record<'workId' | 'volumeId' | 'chapterId', string>,
	bible: ResolvedBible,
): Promise<string> {
	const here = project.store.getChapter(workId, chapterId)?.seq ?? 0
	const recent = project.store
		.listChapters(workId)
		.filter(({ seq }) => seq < here)
		.sort((a, b) => b.seq - a.seq)
		.slice(0, RECENT_CHAPTERS)
	const listed = new Set(bible.character.map((c) => c.id))
	const names = new Map<string, Set<string>>()
	for (const chapter of recent) {
		const scenes = await readChapterScripts(project, {
			workId,
			volumeId: chapter.volumeId ?? volumeId,
			chapterId: chapter.chapterId,
		}).then(
			(result) => result.scenes,
			(error) => {
				if (error instanceof DomainScriptError) return []
				throw error
			},
		)
		for (const line of scenes.flatMap((s) => s.parsed).flatMap((s) => s.lines))
			if (
				line.type === 'text' &&
				line.speaker &&
				line.alias &&
				!listed.has(line.speaker)
			)
				names.set(
					line.speaker,
					(names.get(line.speaker) ?? new Set()).add(line.alias),
				)
	}
	if (!names.size) return ''
	return `\n\n#### 前文出现过的路人（同一个人再出场时沿用原编号和显示名，不另起编号；不同的人用新编号）\n${[
		...names,
	]
		.map(([id, aliases]) => `- \`${id}\` ${[...aliases].join('、')}`)
		.join('\n')}`
}
