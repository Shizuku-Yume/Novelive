import type { ChapterRef } from '@novelive/format/model'
import type { DomainProject } from '../../domain/project'
import { readChapterScripts } from '../../domain/script'

export async function reviewScript(
	project: DomainProject,
	chapter: ChapterRef,
) {
	const { scenes } = await readChapterScripts(project, chapter)
	// 按场次和行的顺序审稿。定位编号、排版坐标和导演补的动作不算返修。
	return scenes.flatMap(({ parsed }) =>
		parsed.map(({ title, source, lines }) => ({
			title,
			from: source.from,
			to: source.to,
			lines: lines
				.filter((line) => line.type !== 'action')
				.map(({ id: _id, line: _line, col: _col, ...body }) => body),
		})),
	)
}
