import { randomUUID } from 'node:crypto'
import type { CommandOutput, ObjectRef } from '../../contract'
import { stageKinds } from '../../contract'
import { findOrCreateProducerSession, gateMatches } from '../../crew'
import { currentGate, gateParts, latestGates } from '../../domain/gates'
import { illustrationSources } from '../../domain/illustrations'
import { openItems } from '../../domain/items'
import {
	adaptationChapters,
	outlineRevision,
	readOutline,
	saveOutlineDraft,
} from '../../domain/outline'
import { type DomainProject, DomainProjectError } from '../../domain/project'
import type { CapabilityHandlerModule, CrewHandlerContext } from './types'

function stages(
	project: DomainProject,
	workId: string,
): CommandOutput<'workflow.stage.get'> {
	const work = project.store.getWork(workId)
	if (!work) throw new DomainProjectError('not_found', '找不到本作品。')
	const gates = latestGates(project, workId)
	const all = gates.filter((g) => gateMatches(project, g))
	// 退回重画一套造型时整道审阅暂时对不上，已定的画风照样算数，进度不倒退。
	const parts = gates.flatMap((g) =>
		gateParts(project, g).filter(
			(p) =>
				all.includes(g) ||
				(p.kind === 'style' &&
					p.status === 'accepted' &&
					p.adoptedRef?.contentId ===
						project.store.getAsset(workId, p.target.id)?.currentContent
							?.contentId),
		),
	)
	const chapters = adaptationChapters(project, workId)
	const first = chapters[0]
	const imported = { kind: 'work', id: workId, revision: work.revision }
	const chapterResult = (c: (typeof chapters)[number]): ObjectRef => ({
		kind: 'chapter',
		id: c.chapterId,
		chapterId: c.chapterId,
		revision: c.revision,
	})
	const published = chapters.filter((c) => c.published).map(chapterResult)
	const hasImages = illustrationSources(project, workId).length > 0
	const playtests = all.filter((g) => g.stepId === 'ch1_playtest')
	const playtest =
		playtests.find((g) => g.status === 'completed') ??
		playtests.find((g) => g.scopeId === first?.chapterId)
	const visual = currentGate(project, workId, 'first_chapter_visual')
	const options = {
		import: [],
		outline: ['rename', 'move', 'split', 'merge', 'participation'],
		illustrations: ['screen'],
		style: ['description', 'reference'],
		characters: ['outfit'],
		first_chapter: ['play', 'script'],
		production: ['chapter'],
	}
	let active = false
	return {
		workId,
		stages: stageKinds.map((stepId, order) => {
			const matching = parts.filter(
				(p) =>
					p.kind ===
					(stepId === 'characters'
						? 'outfit'
						: stepId === 'first_chapter'
							? 'playtest'
							: stepId),
			)
			const applicable =
				stepId === 'illustrations'
					? hasImages
					: stepId === 'first_chapter'
						? Boolean(first)
						: stepId === 'characters'
							? visual?.status !== 'completed' || matching.length > 0
							: true
			const results: ObjectRef[] =
				stepId === 'import'
					? [imported]
					: stepId === 'outline'
						? [
								{
									kind: 'outline',
									id: workId,
									revision: outlineRevision(project, workId),
								},
							]
						: stepId === 'production'
							? published
							: stepId === 'first_chapter'
								? first?.published
									? [chapterResult(first)]
									: []
								: matching.flatMap((p) =>
										p.resultRef
											? [
													p.adoptedRef
														? { ...p.resultRef, contentRef: p.adoptedRef }
														: p.resultRef,
												]
											: [],
									)
			const done =
				stepId === 'import' ||
				(stepId === 'production'
					? published.length === chapters.length &&
						chapters.length > 0 &&
						(!playtest || playtest.status === 'completed')
					: stepId === 'first_chapter'
						? playtest
							? playtest.status === 'completed'
							: Boolean(first?.published)
						: // 造型确认过就往下走；后面新出场的人不把进度拉回来。
							(stepId === 'characters' && visual?.status === 'completed') ||
							(matching.length > 0 &&
								matching.every((p) => p.status === 'accepted')))
			const status = !applicable
				? 'skipped'
				: done
					? 'completed'
					: // 前面都做完了，这一步就是现在的位置，哪怕还没有成果。
						matching.some((p) => p.status === 'ready') || !active
						? 'current'
						: 'future'
			if (status === 'current') active = true
			return {
				stepId,
				order,
				applicable,
				status,
				results,
				editable: done && applicable ? options[stepId] : [],
			}
		}),
	}
}
export const outlineHandlerModule: CapabilityHandlerModule<CrewHandlerContext> =
	{
		capability: 'outline',
		register(registry, ctx) {
			registry.register('workflow.outline.propose', async ({ workId }) =>
				ctx.runWrapped(async () => {
					const project = await ctx.openProjectForWork(workId)
					return project.store.runInTransaction(() => {
						const current = openItems(project, workId).find(
							(item) => item.decisionRef?.decisionKind === 'outline',
						)?.decisionRef
						if (current)
							return { proposalId: current.proposalId, itemId: current.itemId }
						if (currentGate(project, workId, 'outline')?.status !== 'completed')
							throw new DomainProjectError('conflict', '请先完成目录阶段。')
						const session = findOrCreateProducerSession(project, workId)
						const { proposalId } = project.store.createProposal({
							workId,
							proposalId: randomUUID(),
							sessionId: session.sessionId,
							actionKind: 'outline',
							targetKind: 'work',
							targetId: workId,
							targetRevision: outlineRevision(project, workId),
							status: 'pending',
							summary: { title: '修订目录', summary: '只调整所选章节和分卷。' },
						})
						return { proposalId, itemId: proposalId }
					})
				}),
			)
			registry.register('workflow.outline.get', async (input) =>
				ctx.runWrapped(async () =>
					readOutline(await ctx.openProjectForWork(input.workId), input),
				),
			)
			registry.register('workflow.outline.draft', async (input) =>
				ctx.runWrapped(async () => {
					const project = await ctx.openProjectForWork(input.workId)
					saveOutlineDraft(project, input.workId, input.itemId, input.selection)
					return readOutline(project, input)
				}),
			)
			registry.register('workflow.stage.get', async (input) =>
				ctx.runWrapped(async () =>
					stages(await ctx.openProjectForWork(input.workId), input.workId),
				),
			)
		},
	}
