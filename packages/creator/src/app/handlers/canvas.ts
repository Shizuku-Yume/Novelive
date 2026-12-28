import type { CommandInput, CommandOutput } from '../../contract'
import { listClearedGates } from '../../crew'
import {
	type DomainProject,
	DomainProjectError,
	resolveInheritedBible,
	workAssetLabel,
} from '../../domain'
import { getAssetCandidate, isFlagged } from '../../domain/assets'
import { currentGate, gateParts, readGate } from '../../domain/gates'
import { illustrationFiles } from '../../domain/illustrations'
import { readItem } from '../../domain/items'
import { readOutline } from '../../domain/outline'
import type { CapabilityHandlerModule, CrewHandlerContext } from './types'

async function buildCanvasSnapshot(
	ctx: CrewHandlerContext,
	project: DomainProject,
	workId: string,
	kind: NonNullable<CommandInput<'canvas.get'>['kind']>,
	outline: CommandOutput<'workflow.outline.get'> | undefined,
): Promise<CommandOutput<'canvas.get'>> {
	const work = project.store.getWork(workId)
	if (!work) {
		throw new DomainProjectError('not_found', '找不到作品', workId)
	}
	const clearedGates = listClearedGates(project, workId)
	if (outline) {
		const { chapters, total } = outline
		return {
			workId,
			kind,
			confirmed: clearedGates.has('outline'),
			title: '分卷与章节大纲',
			summary: `共 ${total} 章，请核对章节顺序与范围。`,
			items: chapters.map((ch) => ({
				itemId: ch.chapterId,
				kind: 'chapter',
				title: ch.title,
				subtitle: `第 ${ch.seq} 章`,
				status: ch.published ? 'approved' : 'ready',
				chapterId: ch.chapterId,
				seq: ch.seq,
				revision: ch.revision,
			})),
		}
	}
	if (kind === 'illustrations') {
		const assets = project.store.listAssets(workId, {
			kind: 'illustration',
		})
		const illustrations = await Promise.all(
			Array.from(
				illustrationFiles(project, workId).values(),
				async ({ source, chapterTitle, cachePath }) => ({
					...source,
					chapterTitle,
					cachePath: await ctx.copyProjectImageToCache(project, cachePath),
				}),
			),
		)
		const selected = new Map(
			illustrations.map((row) => [row.illustrationId, row.keep]),
		)
		const items = await Promise.all(
			assets.map(async (asset) => {
				const cachePath = await ctx.copyProjectImageToCache(
					project,
					asset.filePath,
				)
				return {
					itemId: asset.assetId,
					kind: 'illustration',
					title:
						typeof asset.metadata.label === 'string'
							? asset.metadata.label
							: workAssetLabel(project, workId, asset.assetId),
					status:
						asset.status === 'drawn'
							? ('approved' as const)
							: asset.status === 'needs_attention'
								? ('needs_attention' as const)
								: ('ready' as const),
					selected: selected.get(
						typeof asset.metadata.illustrationId === 'string'
							? asset.metadata.illustrationId
							: asset.assetId,
					),
					...(cachePath ? { cachePath } : {}),
					assetId: asset.assetId,
					revision: asset.revision,
				}
			}),
		)
		return {
			workId,
			kind,
			confirmed: clearedGates.has('illustrations'),
			title: '原作插图筛选',
			illustrations,
			summary:
				illustrations.length > 0
					? `共发现 ${illustrations.length} 张原作插图。`
					: '当前工程无待筛选的原作插图。',
			items,
		}
	}
	if (kind === 'bible') {
		const bible = await resolveInheritedBible(project, {
			level: 'work',
			volumeId: work.volumeId,
			workId,
		})
		const items: CommandOutput<'canvas.get'>['items'] = [
			...bible.character.map((c) => ({
				itemId: `character:${c.id}`,
				kind: 'character',
				title: c.name,
				subtitle: '角色设定',
				status: 'ready' as const,
			})),
			...bible.location.map((l) => ({
				itemId: `location:${l.id}`,
				kind: 'location',
				title: l.name,
				subtitle: '场景设定',
				status: 'ready' as const,
			})),
			...bible.style.map((s) => ({
				itemId: `style:${s.id}`,
				kind: 'style',
				title:
					s.description.trim().length > 0
						? s.description.trim().slice(0, 40)
						: '画风设定',
				subtitle: '画风设定',
				status: 'ready' as const,
			})),
		]
		return {
			workId,
			kind,
			confirmed: clearedGates.has('bible'),
			title: '作品设定集核对',
			summary: `共 ${items.length} 项核心设定条目。`,
			items,
		}
	}
	// visual_finalize
	const assets = project.store
		.listAssets(workId)
		.filter(
			(a) =>
				a.kind === 'style' || a.kind === 'character' || a.kind === 'location',
		)
	const items = await Promise.all(
		assets.map(async (asset) => {
			const cachePath = await ctx.copyProjectImageToCache(
				project,
				asset.filePath,
			)
			return {
				itemId: asset.assetId,
				kind: asset.kind,
				title: workAssetLabel(project, workId, asset.assetId),
				status:
					asset.status === 'drawn'
						? ('approved' as const)
						: asset.status === 'stale'
							? ('stale' as const)
							: asset.status === 'needs_attention'
								? ('needs_attention' as const)
								: ('draft' as const),
				...(cachePath ? { cachePath } : {}),
				assetId: asset.assetId,
				revision: asset.revision,
			}
		}),
	)
	return {
		workId,
		kind,
		confirmed: clearedGates.has('first_chapter_visual'),
		title: '首章视觉与画风定稿',
		summary: '确认画风基准与首章主要角色立绘定稿后即可推进后续章节制作。',
		items,
	}
}

export const canvasHandlerModule: CapabilityHandlerModule<CrewHandlerContext> =
	{
		capability: 'canvas',
		register(registry, ctx) {
			registry.register('canvas.get', async (input) =>
				ctx.runWrapped(async () => {
					const project = await ctx.openProjectForWork(input.workId)
					const { workId } = input
					const item = input.itemId
						? readItem(project, workId, input.itemId)
						: undefined
					if (item && !item.gateId)
						throw new DomainProjectError('conflict', '此事项不属于审阅画布。')
					const gate = item?.gateId
						? readGate(project, workId, item.gateId)
						: currentGate(
								project,
								workId,
								input.kind === 'visual_finalize'
									? 'first_chapter_visual'
									: input.kind === 'illustrations'
										? 'outline'
										: (input.kind ?? 'outline'),
							)
					const parts = gate ? gateParts(project, gate) : []
					const active = input.partId
						? parts.find((p) => p.partId === input.partId)
						: (parts.find((p) => p.status === 'ready') ?? parts.at(-1))
					if (input.partId && !active)
						throw new DomainProjectError('not_found', '找不到本次审阅的子项。')
					const kind =
						input.kind ??
						(active?.kind === 'illustrations'
							? 'illustrations'
							: gate?.stepId === 'first_chapter_visual'
								? 'visual_finalize'
								: 'outline')
					const outline =
						kind === 'outline' ? await readOutline(project, input) : undefined
					const base = await buildCanvasSnapshot(
						ctx,
						project,
						workId,
						kind,
						outline,
					)
					for (const p of parts)
						for (const candidate of p.candidates) {
							const stored = getAssetCandidate(project, candidate.candidateId)
							if (stored?.state !== 'pending') continue
							candidate.note = stored.inspectionSummary ?? undefined
							if (
								p.inspection !== 'skipped' &&
								(p.kind === 'outfit' || p.kind === 'style')
							) {
								candidate.inspection = !stored.inspectionSummary
									? 'pending'
									: isFlagged(stored)
										? 'failed'
										: 'passed'
							}
							candidate.cachePath = await ctx.copyProjectImageToCache(
								project,
								stored.filePath,
							)
						}
					return {
						...base,
						...(outline
							? {
									total: outline.total,
									nextCursor: outline.nextCursor,
									baseRevisions: outline.baseRevisions,
									draft: outline.draft,
								}
							: {}),
						...(gate
							? {
									gateId: gate.gateId,
									planRevision: gate.planRevision,
									requiredParts: parts,
									activePart: active,
									confirmed:
										active?.status === 'accepted' ||
										gate.status === 'completed',
								}
							: {}),
					}
				}),
			)
		},
	}
