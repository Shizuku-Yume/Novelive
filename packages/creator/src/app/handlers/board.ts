import { evaluateChapterPlan } from '../../crew'
import {
	type ChapterRecord,
	createDisplayTextResolver,
	type DomainProject,
} from '../../domain'
import { chaptersPage, stepRows } from '../../domain/board'
import { latestCheck } from '../../domain/settings'
import { bookUsage, pictureForecast } from '../../domain/usage'
import { CREW_TOOL_DISPLAY_OPTIONS } from './dto'
import type { CapabilityHandlerModule, CrewHandlerContext } from './types'

export function readProjectedSteps(
	project: DomainProject,
	chapter: ChapterRecord,
	resolve = createDisplayTextResolver(
		project,
		chapter.workId,
		CREW_TOOL_DISPLAY_OPTIONS,
	),
) {
	const { workId } = chapter
	const plan = evaluateChapterPlan(project, workId, chapter)
	const first = project.database
		.prepare(
			'SELECT chapter_id FROM chapter WHERE work_id=? AND participates_in_adaptation=1 ORDER BY seq,chapter_id LIMIT 1',
		)
		.get(workId)
	// 调度按计划执行章节实例；发布和首章试玩是两个收尾步骤。
	const ids = plan.steps
		.filter(
			(s) =>
				s.options?.kind === 'custom_check' || s.stepId.startsWith('chapter_'),
		)
		.map((s) => s.stepId)
	if (!plan.stepMap.chapter_publish) ids.push('chapter_publish')
	if (first?.chapter_id === chapter.chapterId) ids.push('ch1_playtest')
	const rows = stepRows(
		project,
		chapter,
		ids.map((stepId) => {
			const step = plan.stepMap[stepId]
			return {
				stepId,
				role: step?.role ?? 'producer',
				status: step?.enabled === false ? 'disabled' : 'pending',
			}
		}),
		resolve,
	)
	return rows.map((row) => {
		const step = plan.stepMap[row.stepId]
		if (step?.options?.kind !== 'custom_check') return row
		const action = resolve(String(step.options.requirement))
		const receipt = latestCheck(project, workId, chapter.chapterId, step)
		if (row.status === 'completed' && receipt?.verdict !== 'pass')
			return {
				stepId: step.stepId,
				role: step.role,
				status: 'pending' as const,
				action,
			}
		return {
			...row,
			action,
			...(receipt ? { lastResult: resolve(receipt.summary) } : {}),
		}
	})
}
export const boardHandlerModule: CapabilityHandlerModule<CrewHandlerContext> = {
	capability: 'board',
	register(registry, ctx) {
		registry.register('crew.bookUsage', ({ workId }) =>
			ctx.runWrapped(async () =>
				bookUsage(await ctx.openProjectForWork(workId), workId),
			),
		)
		registry.register('crew.pictureForecast', ({ workId }) =>
			ctx.runWrapped(async () =>
				pictureForecast(await ctx.openProjectForWork(workId), workId),
			),
		)
		registry.register('crew.chapters', async (input) =>
			ctx.runWrapped(async () => {
				const project = await ctx.openProjectForWork(input.workId)
				const page = chaptersPage(project, input)
				const resolve = createDisplayTextResolver(
					project,
					input.workId,
					CREW_TOOL_DISPLAY_OPTIONS,
				)
				const rows = await Promise.all(
					page.rows.map(async ({ chapter, values, picture }) => {
						const steps = readProjectedSteps(project, chapter, resolve)
						const cachePath =
							picture &&
							(await ctx.copyProjectImageToCache(project, picture.path))
						return {
							...values,
							steps,
							...(cachePath
								? { thumbnail: { assetId: picture.assetId, cachePath } }
								: {}),
						}
					}),
				)
				return { ...page, rows }
			}),
		)
	},
}
