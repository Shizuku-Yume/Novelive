import type { SampleArt } from '../../contract/sample'
import type { RoleModelBinding } from '../../contract/settings'
import { evaluateWorkflowPlan } from '../../crew'
import { type DomainProject, DomainProjectError } from '../../domain/project'
import {
	changeSample,
	illustrateSample,
	openSample,
	runSample,
} from '../../domain/sample'
import { preferences } from '../../domain/settings'
import { withUsage } from '../../usage'
import { recordExternalAssetReplaced } from './external-sync'
import { painterRevision, sampleDrawing } from './illustration'
import type { CapabilityHandlerModule, CrewHandlerContext } from './types'

function withPainter(
	art: SampleArt | undefined,
	painter: SampleArt['painter'],
	pin: string,
) {
	if (!art) return
	art.painter = painter
	art.revision = `${pin}:${art.revision}`
}

function verifiedRevision(revision: string, pin: string) {
	const prefix = `${pin}:`
	if (!revision.startsWith(prefix))
		throw new DomainProjectError('conflict', '绘图设置已变更，请重新确认。')
	return revision.slice(prefix.length)
}

export const sampleHandlerModule: CapabilityHandlerModule<CrewHandlerContext> =
	{
		capability: 'sample',
		register(registry, ctx) {
			const defaults = async () =>
				(await ctx.deps.readCrewConfig?.())?.creationDefaults
			const imageRole = async () =>
				(await ctx.deps.resolveModel?.preflight?.())?.roles.find(
					(r) => r.role === 'image',
				)
			const cache = (project: DomainProject) => (path: string) =>
				ctx.copyProjectImageToCache(project, path)
			registry.register('sample.open', (input) =>
				ctx.runWrapped(async () => {
					const project = await ctx.openProjectForWork(input.workId)
					const sample = await openSample(
						project,
						input,
						await defaults(),
						cache(project),
					)
					// 试写独立于制作流程：关闭整章写作不会取消本章的模型绑定。
					const { workId } = input
					const chapter = project.store.getChapter(workId, sample.chapterId)
					if (!chapter)
						throw { code: 'not_found', message: '所选章节已不存在。' }
					const { chapter_write } = evaluateWorkflowPlan(
						project,
						chapter,
					).stepMap
					const check = await ctx.deps.resolveModel?.preflight?.({
						work: preferences(project, workId).memberModelOverrides,
						steps: [
							{
								role: 'writer',
								stepId: 'chapter_write',
								modelBinding: chapter_write?.options?.modelBinding as
									| RoleModelBinding
									| undefined,
							},
						],
					})
					if (sample.latest?.art) {
						const painter = check?.roles.find((r) => r.role === 'image')
						withPainter(
							sample.latest.art,
							painter,
							await painterRevision(ctx, painter),
						)
					}
					return { ...sample, writer: check?.steps?.[0] }
				}),
			)
			registry.register('sample.run', (input, signal) =>
				ctx.runWrapped(async () => {
					const { workId, sourceIds, actionId } = input
					const project = await ctx.openProjectForWork(workId)
					const startedAt = new Date().toISOString()
					let turns = 0
					let tokens = 0
					let phase: 'preparing' | 'writing' | undefined
					const publish = (done = false) => {
						if (!actionId || !phase) return
						ctx.publishWorkEvent(workId, {
							type: 'action.progress',
							payload: {
								workId,
								actionId,
								kind: 'sample',
								phase,
								startedAt,
								turns,
								tokens,
								done,
							},
						})
					}
					return runSample(
						project,
						input,
						signal,
						defaults,
						cache(project),
						(chapter, sampleText, usage) =>
							withUsage(
								project,
								workId,
								'write',
								() =>
									ctx.ensureScheduler(workId, project).previewWriting(chapter, {
										preview: true,
										signal,
										sourceIds,
										sampleText,
										onPhase: (next) => {
											phase = next
											publish()
										},
										onUsage: (turn, input, output) => {
											usage.inputTokens += input
											usage.outputTokens += output
											turns = turn
											tokens = usage.inputTokens + usage.outputTokens
										},
									}),
								'sample',
							),
					).finally(() => publish(true))
				}),
			)
			registry.register('sample.planArt', (input, signal) =>
				ctx.runWrapped(async () => {
					const project = await ctx.openProjectForWork(input.workId)
					const result = await illustrateSample(
						project,
						input,
						signal,
						defaults,
						cache(project),
					)
					const painter = await imageRole()
					withPainter(result.art, painter, await painterRevision(ctx, painter))
					return result
				}),
			)
			registry.register('sample.drawArt', (input, signal) =>
				ctx.runWrapped(async () => {
					const { workId } = input
					const project = await ctx.openProjectForWork(workId)
					const painter = await imageRole()
					const pin = await painterRevision(ctx, painter)
					const revision = verifiedRevision(input.revision, pin)
					const result = await illustrateSample(
						project,
						{ ...input, revision },
						signal,
						defaults,
						cache(project),
						sampleDrawing(ctx, project, workId, pin, signal),
					)
					withPainter(result.art, painter, pin)
					return result
				}),
			)
			registry.register('sample.adopt', (input, signal) =>
				ctx.runWrapped(async () => {
					const adopted = await changeSample(
						await ctx.openProjectForWork(input.workId),
						input.artRevision
							? {
									...input,
									artRevision: verifiedRevision(
										input.artRevision,
										await painterRevision(ctx),
									),
								}
							: input,
						'adopt',
						await defaults(),
						signal,
					)
					for (const assetId of adopted)
						await recordExternalAssetReplaced(ctx, input.workId, assetId)
					return { adopted: true as const }
				}),
			)
			registry.register('sample.discard', (input, signal) =>
				ctx.runWrapped(async () => {
					await changeSample(
						await ctx.openProjectForWork(input.workId),
						input,
						'discard',
						undefined,
						signal,
					)
					return { discarded: true as const }
				}),
			)
		},
	}
