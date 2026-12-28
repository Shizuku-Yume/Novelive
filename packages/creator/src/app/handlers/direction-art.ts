import { randomUUID } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import type { CommandInput } from '../../contract'
import type {
	DirectionArt,
	DirectionArtPlan,
	DirectionRequest,
	DirectionSaved,
} from '../../contract/direction'
import { requestExplicitRetry } from '../../crew'
import {
	type ArtEntry,
	applyDirection,
	artReceipt,
	artTask,
	authorizeArt,
	type Binding,
	checkDirectionDraft,
	directionContext,
	editArt,
	markPaused,
	projectArt,
	rememberArt,
	renderDirection,
	type Selection,
	staleArt,
	startedArt,
} from '../../domain/direction'
import { type DomainProject, DomainProjectError } from '../../domain/project'
import {
	directionIllustration,
	IllustrationPaused,
	painterRevision,
} from './illustration'
import type { CommandRegistryLike, CrewHandlerContext } from './types'

const cache =
	(ctx: CrewHandlerContext, project: DomainProject) => (path: string) =>
		ctx.copyProjectImageToCache(project, path)

async function bindPlan(
	ctx: CrewHandlerContext,
	project: DomainProject,
	selection: Selection,
	plan: DirectionArtPlan,
	planId: string,
): Promise<ArtEntry> {
	const { workId, chapterId } = selection.input
	const chapter = project.store.getChapter(workId, chapterId) ?? staleArt()
	const painter = await painterRevision(ctx)
	const references = await Promise.all(
		plan.needArt.map(async (need) => ({
			assetId: need.assetId,
			revision: (await directionIllustration(ctx, project, chapter, need))
				.revision,
		})),
	)
	return {
		workId,
		chapterId,
		planId,
		plan,
		painter,
		references,
		lines: selection.lines
			.slice(selection.from, selection.to + 2)
			.map((f) => f.lineId),
		authorization: randomUUID(),
		paused: [],
	}
}

export async function saveDirectionArt(
	ctx: CrewHandlerContext,
	project: DomainProject,
	input: DirectionRequest,
	plan: DirectionArtPlan,
	signal: AbortSignal,
): Promise<DirectionArt> {
	const { selection, basis } = await directionContext(project, input)
	if (plan.basis !== basis) staleArt()
	const item = await bindPlan(ctx, project, selection, plan, randomUUID())
	const { saved } = await projectArt(project, item, cache(ctx, project))
	signal.throwIfAborted()
	rememberArt(project, item)
	return saved.art
}

function exclusive<T>(
	project: DomainProject,
	input: Binding,
	run: () => Promise<T>,
) {
	const key = `direction:${input.workId}:${input.chapterId}:${input.planId}`
	if (project.locks.isLocked(key))
		throw new DomainProjectError('conflict', '这组图片正在处理，请稍后再试。')
	return project.locks.withLock(key, run)
}

export function withDirectionArt<T>(
	ctx: CrewHandlerContext,
	project: DomainProject,
	input: Binding,
	apply: (
		saved: DirectionSaved,
		finish: (
			adoptedAssetIds: string[],
		) => Promise<readonly (readonly [string, string | null])[]>,
	) => Promise<T>,
): Promise<T> {
	return exclusive(project, input, () =>
		editArt(project, input, cache(ctx, project), ({ saved, finish }) =>
			apply(saved, finish),
		),
	)
}

async function draw(
	ctx: CrewHandlerContext,
	project: DomainProject,
	input: CommandInput<'direction.drawArt'>,
	signal: AbortSignal,
) {
	const { assetIds, workId, chapterId, redraw } = input
	if (
		!assetIds.length ||
		assetIds.length !== input.imageRequests ||
		new Set(assetIds).size !== assetIds.length
	)
		staleArt()
	const copy = cache(ctx, project)
	async function checkSource(plan: DirectionArtPlan) {
		const { basis, selection, saved } = await directionContext(project, input)
		if (plan.basis !== basis) staleArt()
		signal.throwIfAborted()
		return checkDirectionDraft(project, selection, saved).check
	}
	const { authorized, targets, retryPaused } = await editArt(
		project,
		input,
		copy,
		async ({ item, rows, store }) => {
			await checkSource(item.plan)
			const chapter = project.store.getChapter(workId, chapterId) ?? staleArt()
			if (item.painter !== (await painterRevision(ctx))) staleArt()
			const targets = await Promise.all(
				assetIds.map(async (id) => {
					const { last, target } =
						rows.find((r) => r.target.assetId === id) ?? staleArt()
					const need =
						item.plan.needArt.find((n) => n.assetId === id) ?? staleArt()
					const repeat = ['unknown', 'ready', 'changed'].includes(target.status)
					if (
						target.status === 'drawing' ||
						repeat !== Boolean(redraw) ||
						(repeat && assetIds.length !== 1)
					)
						staleArt()
					const illustration = await directionIllustration(
						ctx,
						project,
						chapter,
						need,
					)
					if (
						item.references.find((r) => r.assetId === id)?.revision !==
						illustration.revision
					)
						staleArt()
					return { id, last, illustration }
				}),
			)
			// Consume the confirmation before the first external call. A crash or
			// cancellation cannot replay it, even if no receipt has been written yet.
			const authorized = authorizeArt(item, assetIds)
			await store(authorized, signal)
			return {
				authorized,
				targets,
				retryPaused: assetIds.some((id) => item.paused.includes(id)),
			}
		},
	)
	// Only a new confirmation for a previously paused target can resume the channel.
	if (retryPaused) {
		signal.throwIfAborted()
		await ctx.deps.resumeImageQuota?.()
	}
	let current = authorized
	for (const { id, last, illustration } of targets) {
		signal.throwIfAborted()
		const taskId = artTask(authorized, id)
		try {
			await project.locks.withLock(taskId, () =>
				illustration.draw(
					taskId,
					authorized.painter,
					signal,
					async () => {
						await checkSource(authorized.plan)
						if (
							!isDeepStrictEqual(artReceipt(project, authorized, id)[0], last)
						)
							staleArt()
						if (
							!last ||
							last.state === 'rejected' ||
							last.state === 'delivered'
						)
							return
						if (last.state !== 'unknown' || !redraw) staleArt()
						const { requestKey, executionId } = last
						if (last.approved === null) {
							const result = await requestExplicitRetry(
								project,
								{ workId, requestKey, executionId },
								ctx.deps.verifyModelRequest,
							)
							if (result !== 'unbound') staleArt()
							await checkSource(authorized.plan)
						}
						return requestKey
					},
					() => checkSource(authorized.plan),
				),
			)
		} catch (error) {
			if (!(error instanceof IllustrationPaused)) throw error
			current = await markPaused(project, authorized, id)
			break
		}
	}
	return (await projectArt(project, current, copy)).saved
}

// Use stable line IDs when the text alone changed. If the selected range moved,
// carry the action's offset and restore boundary across, then validate the whole
// result against the new timeline before replacing any anchors.
function rearrange(item: ArtEntry, selection: Selection) {
	const { sceneId, fromLineId, toLineId } = selection.input
	const plan = item.plan
	const same =
		plan.sceneId === sceneId &&
		plan.fromLineId === fromLineId &&
		plan.toLineId === toLineId
	const line = (id: string) => {
		if (same && selection.lines.some((f) => f.lineId === id)) return id
		const index = item.lines.indexOf(id)
		if (index < 0) staleArt()
		const after = item.lines.indexOf(plan.toLineId) + 1
		return (
			selection.lines[
				index === after ? selection.to + 1 : selection.from + index
			]?.lineId ?? staleArt()
		)
	}
	const groups = plan.groups.map((group) => ({
		...group,
		ops: group.ops.map((op) => ({
			...op,
			atLineId: line(op.atLineId),
			...(op.untilLineId && { untilLineId: line(op.untilLineId) }),
			...(op.replace && {
				replace: { ...op.replace, lineId: line(op.replace.lineId) },
			}),
		})),
	}))
	return renderDirection(selection, groups, plan.needArt)
}

export function registerDirectionArt(
	registry: CommandRegistryLike,
	ctx: CrewHandlerContext,
) {
	registry.register('direction.openArt', (input) =>
		ctx.runWrapped(async () => {
			const project = await ctx.openProjectForWork(input.workId)
			const entries = await startedArt(project, input)
			const copy = cache(ctx, project)
			const plans = await Promise.all(
				entries.map(
					async (item) => (await projectArt(project, item, copy)).saved,
				),
			)
			return { plans }
		}),
	)
	registry.register('direction.drawArt', (input, signal) =>
		ctx.runWrapped(async () => {
			const project = await ctx.openProjectForWork(input.workId)
			return exclusive(project, input, () => draw(ctx, project, input, signal))
		}),
	)
	registry.register('direction.dismissArt', (input, signal) =>
		ctx.runWrapped(async () => {
			const project = await ctx.openProjectForWork(input.workId)
			return exclusive(project, input, () =>
				editArt(project, input, cache(ctx, project), async ({ dismiss }) => {
					await dismiss(signal)
					return { dismissed: true }
				}),
			)
		}),
	)
	registry.register('direction.arrangeArt', (input, signal) =>
		ctx.runWrapped(async () => {
			const project = await ctx.openProjectForWork(input.workId)
			const copy = cache(ctx, project)
			return exclusive(project, input, () =>
				editArt(project, input, copy, async ({ item, started, store }) => {
					const { basis, selection } = await directionContext(project, input)
					const { sceneId, fromLineId, toLineId } = input
					const { groups, needArt } = rearrange(item, selection)
					const scenes = applyDirection(
						selection,
						groups.filter((g) => !g.artId),
					).scenes
					const plan = {
						basis,
						sceneId,
						fromLineId,
						toLineId,
						groups,
						needArt,
						reason: item.plan.reason,
					}
					const next = await bindPlan(
						ctx,
						project,
						selection,
						plan,
						item.planId,
					)
					next.paused = item.paused
					const { saved } = await projectArt(project, next, copy)
					signal.throwIfAborted()
					if (started) await store(next, signal)
					else rememberArt(project, next)
					return { ...saved, scenes }
				}),
			)
		}),
	)
}
