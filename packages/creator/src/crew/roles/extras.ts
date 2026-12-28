import type { ResolvedBible } from '../../domain/bible'
import type { DomainProject } from '../../domain/project'
import { DomainScriptError, readChapterScripts } from '../../domain/script'
import { earlierDigests } from '../../domain/series'
import { SourceIndex } from '../../domain/source'

const RECENT_CHAPTERS = 12

export async function earlierStory(
	project: DomainProject,
	ref: { workId: string; volumeId: string },
) {
	const story = await earlierDigests(project, ref)
	return story && `\n\n#### 前几卷剧情（只作背景，不写进本章）\n${story}`
}

/**
 * 人物表按全书整理，名字常比原文揭晓得早。拿原文核对名字第一次出现的位置，
 * 告诉编剧本章哪些人还不能用真名。译本里查不到的名字不作判断。
 */
export function unnamedCharacters(
	project: DomainProject,
	workId: string,
	chapterId: string,
	bible: ResolvedBible,
	chapterSeqMap: ReadonlyMap<string, number>,
	source: string,
): Map<string, string> {
	const names = new Map(
		bible.character
			// 前几卷就登场的人，名字早已揭晓。
			.filter(
				(c) => !c.firstSeenChapter || chapterSeqMap.has(c.firstSeenChapter),
			)
			.map((c) => [
				c.id,
				[
					c.name,
					c.originalName ?? '',
					...bible.glossary
						.filter((g) => g.written === c.name)
						.map((g) => g.original),
				].flatMap((name) =>
					name.split(/[\s·・=＝]+/).filter((part) => part.length > 1),
				),
			]),
	)
	const here = chapterSeqMap.get(chapterId) ?? 0
	const notes = new Map<string, string>()
	for (const [id, at] of new SourceIndex(project.database).firstMentions(
		workId,
		names,
		here,
	)) {
		const character = bible.character.find((c) => c.id === id)
		if (!character) continue
		const { name, originalName, aliases = [] } = character
		// 原文人名不是遮名。否则提示会让编剧在揭晓前直接写出原名。
		const used = aliases.filter(
			(alias) =>
				alias !== name &&
				alias !== originalName &&
				source.includes(alias) &&
				!bible.glossary.some(
					(term) => term.original === alias && term.written === name,
				),
		)
		const how = used.length
			? `不要写「${name}」，照原文叫「${used.join('」「')}」：对白写成「${id} as ${used[0]}: 」，旁白也这样称呼`
			: `对白写成「${id} as 原文当时的叫法: 」，旁白和别人的台词也不提真名`
		if (at.chapterId === chapterId)
			notes.set(
				id,
				`原文到 ${at.paragraphId} 才出现这个名字，在那之前${how}（故事跟随的主角自己除外）`,
			)
		else if ((chapterSeqMap.get(at.chapterId) ?? 0) > here)
			notes.set(id, `本章原文还没出现「${name}」这个名字，${how}`)
	}
	return notes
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
