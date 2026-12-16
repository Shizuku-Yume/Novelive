import { setImmediate } from 'node:timers/promises'
import { expect, it } from 'vitest'
import { recordReviewRecovery } from '../../../packages/creator/src/crew/workflow/review-recovery'
import {
	ExecutionStore,
	intent,
	productionDemand,
	requestTask,
} from '../../../packages/creator/src/domain/execution'
import {
	readChapterScripts,
	saveSceneScript,
	withChapterWriteLock,
} from '../../../packages/creator/src/domain/script'
import { replayScenario } from '../../fixtures/crew-decisions'
import { workA as workId } from '../../fixtures/work-packages/series'

it('89-fix：等待真实章锁的继续请求遇到停止，不清停机也不领取复审', async () => {
	await replayScenario(async (h, project) => {
		const [chapter] = project.store.listChapters(workId)
		const { chapterId } = chapter
		const at = { workId, chapterId }
		await h.call('workflow.applyPreset', { workId, preset: 'full_auto' })
		const repair = {
			...productionDemand(workId, chapterId),
			kind: 'repair' as const,
			targetId: chapterId,
		}
		requestTask(project, repair)
		const executions = new ExecutionStore(project)
		executions.start(repair.executionId)
		executions.interrupt(repair.executionId, 'needs_attention')
		const reviewer = project.store.createSession({
			...at,
			anchorKind: 'chapter',
			anchorId: chapterId,
			role: 'reviewer',
			origin: 'pipeline',
			title: '章节审稿',
		})
		const itemId = await recordReviewRecovery(
			project,
			chapter,
			reviewer.sessionId,
			chapter.revision,
			repair.taskId,
		)
		const {
			scenes: [scene],
		} = await readChapterScripts(project, chapter)
		const newer = await saveSceneScript(project, {
			ref: chapter,
			sceneId: scene.sceneId,
			source: scene.source.replace('灯下，雨声渐远。', '庭院的雨已经停了。'),
			expectedRevision: chapter.revision,
		})
		expect(newer.revision).toBe(chapter.revision + 1)
		expect(newer.previousSource).toContain('灯下，雨声渐远。')

		for (let attempt = 0; attempt < 2; attempt++) {
			const held = Promise.withResolvers<void>()
			const release = Promise.withResolvers<void>()
			const lock = withChapterWriteLock(
				project,
				workId,
				chapterId,
				async () => {
					held.resolve()
					await release.promise
				},
			)
			await held.promise
			const resume = h.call('crew.resume', at)
			// Attach the rejection assertion before starting the concurrent stop.
			const rejected = expect(resume).rejects.toMatchObject({
				code: 'cancelled',
			})
			try {
				await setImmediate()
				expect(await h.call('crew.item', { workId, itemId })).toMatchObject({
					status: 'open',
					blockedIds: [repair.taskId],
				})
				const previousEvents = h.events.length
				const stopping = h.call('crew.stop', { workId, reason: '人工停止验证' })
				await expect
					.poll(() =>
						h.events
							.slice(previousEvents)
							.some(
								(e) =>
									e.type === 'crew.queueChanged' &&
									e.payload.entries.some(
										(r) => r.workId === workId && r.manualStop,
									),
							),
					)
					.toBe(true)
				release.resolve()
				await stopping
				await rejected
				expect(intent(project, workId)).toMatchObject({
					manualStop: 1,
					status: 'paused',
					reason: '人工停止验证',
				})
				expect(await h.call('crew.item', { workId, itemId })).toMatchObject({
					status: 'open',
					blockedIds: [repair.taskId],
				})
				expect(executions.get(repair.executionId).status).toBe('interrupted')
				expect(h.requests).toHaveLength(0)
			} finally {
				release.resolve()
				await lock
				await Promise.allSettled([resume, rejected])
			}
		}
		const current = await readChapterScripts(project, chapter)
		expect(current.scenes[0].source).toContain('庭院的雨已经停了。')
	})
})
