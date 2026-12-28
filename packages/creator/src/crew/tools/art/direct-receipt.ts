import type { SceneReceipt } from '../../../domain/screening'
import type { ArtToolsContext } from './types'

interface DeliverySummary {
	chapterId: string
	directivesApplied: number
	sceneUpdated: boolean
	plannedAssetIds: string[]
	mergedExpressions: Record<string, string>
}

export type SceneDetails = SceneReceipt & DeliverySummary

export interface ArtDirectDetails extends DeliverySummary {
	errorMessage?: string
	warning?: string
	summary: string
	chapterRevision?: number
	revising?: boolean
	reviewed?: boolean
	scenes: Omit<
		SceneDetails,
		'chapterId' | 'plannedAssetIds' | 'mergedExpressions'
	>[]
}

export interface SceneResult {
	content: { type: 'text'; text: string }[]
	details: SceneDetails
	isError?: boolean
}

export function feedback(result: SceneResult) {
	const text = result.content.map((c) => c.text).join('')
	return result.isError
		? `场景 ${result.details.sceneId} 没有写入：${text}`
		: text
}

/** 正常交付与中断恢复共用同一份逐场回执。 */
export function directReceipt(
	ctx: ArtToolsContext,
	toolCallId: string,
	chapterId: string,
	summary: string,
	scenes: readonly { sceneId: string }[],
) {
	const { direction } = ctx
	const results: SceneResult[] = []
	const entryId =
		direction &&
		ctx.project.database
			.prepare(
				`SELECT tail_entry_id FROM task_execution WHERE session_id=? AND status='running' AND task_kind IS NULL ORDER BY rowid DESC LIMIT 1`,
			)
			.get(ctx.sessionId)?.tail_entry_id
	const batch = (
		done: SceneDetails[],
		chapterRevision?: number,
	): ArtDirectDetails => ({
		chapterId,
		summary,
		chapterRevision,
		revising: direction?.revising,
		...(direction?.reviewed && { reviewed: true }),
		directivesApplied: done.reduce((n, d) => n + d.directivesApplied, 0),
		sceneUpdated: done.some((d) => d.sceneUpdated),
		plannedAssetIds: [...new Set(done.flatMap((d) => d.plannedAssetIds))],
		mergedExpressions: Object.assign(
			{},
			...done.map((d) => d.mergedExpressions),
		),
		scenes: done.map(
			({
				chapterId: _,
				plannedAssetIds: _ids,
				mergedExpressions: _merged,
				...scene
			}) => scene,
		),
	})
	const checkpoint = entryId
		? (saved?: SceneDetails, revision?: number) => {
				// 成功场在写入事务里留回执；失败场也要在尝试下一场之前记下。
				const attempted = results.map((r) => r.details)
				if (saved) attempted.push(saved)
				const details = batch(
					attempted,
					revision ??
						ctx.project.store.getChapter(ctx.workId, chapterId)?.revision,
				)
				const delivered = details.scenes.filter((s) => !s.errorMessage)
				const unfinished = scenes.slice(attempted.length).map((s) => s.sceneId)
				ctx.project.store.updateSessionStatus(ctx.sessionId, 'running', {
					progress: {
						partialTool: {
							entryId,
							toolCallId,
							...(!delivered.length && { isError: true }),
							text: [
								delivered.length
									? `中断前已交付：${delivered.map((s) => s.sceneId).join('、')}。`
									: '中断前没有场景写入。',
								...results.filter((r) => r.isError).map(feedback),
							].join('\n'),
							details: { ...details, unfinished },
						},
					},
				})
			}
		: undefined

	function record(result: SceneResult) {
		if (result.isError) result.details.errorMessage ??= '这一场没有写入。'
		results.push(result)
		if (result.isError) checkpoint?.()
		direction?.applySceneResult(result.details, !!result.isError)
	}

	return { results, batch, checkpoint, record }
}
