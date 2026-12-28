import { isDeepStrictEqual } from 'node:util'
import {
	type AssetRegistry,
	formatVersion,
	projectFiles,
} from '@novelive/format/model'
import { editScriptLine } from '@novelive/format/script'
import type { CommandInput } from '../../contract'
import type { DirectionSaved } from '../../contract/direction'
import {
	activeAssetPath,
	getAssetCandidate,
	prepareNewAssetCandidateLocked,
} from '../assets'
import { getDraft, putDraft } from '../drafts'
import {
	assetResourceLockKey,
	chapterResourceLockKey,
	commitDomainWrite,
	type DomainProject,
	withWorkAssetRegistryLock,
} from '../project'
import { invalid } from '../rework'
import type { ReadChapterScriptsScene } from '../script'
import { directionContext } from './context'
import { plannedEntry, renderDirection } from './proposal'
import type { Selection } from './timeline'

function staleDraft(): never {
	invalid('剧本草稿已改变，新图仍保留。请从当前草稿重新安排。')
}

/** The editor saves structural changes as scenes, but text edits as anchored deltas. */
export function checkDirectionDraft(
	project: DomainProject,
	selection: Selection,
	saved: ReadChapterScriptsScene[],
) {
	const { workId, chapterId, baseRevision, scenes } = selection.input
	const key = {
		workId,
		kind: 'script' as const,
		ownerId: chapterId,
		baseRevision,
	}
	const draft = getDraft(project, key)
	const { paragraphIds } = selection.options
	const base = saved.map(({ sceneId, source, parsed }) => {
		const range = parsed[0]?.source
		if (!range) staleDraft()
		return {
			sceneId,
			sourceIds: paragraphIds.slice(
				paragraphIds.indexOf(range.from),
				paragraphIds.indexOf(range.to) + 1,
			),
			nvs: source,
		}
	})
	let current = draft?.content.scenes ?? base
	if (!draft?.content.scenes) {
		for (const { sceneId, edit } of draft?.content.edits ?? []) {
			const { nvs } = editScriptLine(current, sceneId, edit, selection.options)
			current = current.map((scene) =>
				scene.sceneId === sceneId ? { ...scene, nvs } : scene,
			)
		}
	}
	if (!isDeepStrictEqual(current, scenes)) staleDraft()
	return {
		key,
		base,
		check() {
			const latest = getDraft(project, key)
			if (
				project.store.getChapter(workId, chapterId)?.revision !==
					baseRevision ||
				latest?.draftId !== draft?.draftId ||
				latest?.updatedAt !== draft?.updatedAt
			)
				staleDraft()
		},
	}
}

type Preview = CommandInput<'direction.preview'>
// Only the latest successful art preview in this open project can be adopted.
const previews = new WeakMap<DomainProject, string>()
type Picked = {
	groups: DirectionSaved['groups']
	needs: DirectionSaved['needArt']
}
type Finish = (
	assetIds: string[],
) => Promise<readonly (readonly [string, string | null])[]>

function selectGroups(input: Preview, plan: DirectionSaved) {
	if (
		input.basis !== plan.basis ||
		input.sceneId !== plan.sceneId ||
		input.fromLineId !== plan.fromLineId ||
		input.toLineId !== plan.toLineId
	)
		staleDraft()
	const groups = plan.groups.filter((group) =>
		input.groups.some((picked) => isDeepStrictEqual(picked, group)),
	)
	if (!isDeepStrictEqual(groups, input.groups))
		invalid('改动与已保存的演出提案不一致，请重新核对。')
	const ids = new Set(
		groups.flatMap((group) => (group.artId ? [group.artId] : [])),
	)
	const needs = plan.needArt.filter((need) => ids.has(need.assetId))
	if (needs.length !== ids.size) invalid('改动所需的新图不在这份提案中。')
	// The revision binds the saved groups and candidate identities. The basis
	// includes the chapter, selection, draft scenes and existing media.
	const proof = JSON.stringify([
		plan.art.planId,
		plan.art.revision,
		plan.basis,
		groups.map((group) => plan.groups.indexOf(group)),
	])
	return { groups, needs, proof }
}

async function resolveSelection(
	project: DomainProject,
	input: Preview,
	plan: DirectionSaved,
	picked: Picked,
) {
	const context = await directionContext(project, input)
	if (context.basis !== plan.basis) staleDraft()
	const { selection } = context
	const { groups, needs } = picked
	const { scenes, groups: rendered } = renderDirection(selection, groups, needs)
	if (!isDeepStrictEqual(rendered, groups))
		invalid('所选演出的改动与预览不一致，请重新提案。')
	const images = needs.map((need) => {
		const { assetId, baseAssetId, kind } = need
		const target = plan.art.targets.find((t) => t.assetId === assetId)
		if (target?.status !== 'ready' || !target.candidateId || !target.cachePath)
			invalid('请先画好所选改动需要的新图。')
		const candidate = getAssetCandidate(project, target.candidateId, 'sample')
		if (
			!candidate ||
			candidate.workId !== input.workId ||
			candidate.assetId !== assetId ||
			candidate.targetRevision !== 0 ||
			candidate.baseAssetId !== (baseAssetId ?? null) ||
			project.store.getAsset(input.workId, assetId)
		)
			invalid('候选图已改变，请重新核对。')
		const reference = selection.options.assets.find((a) => a.id === baseAssetId)
		const [owner, outfitId] = assetId.split('/')
		const entry = plannedEntry(selection, need)
		entry.path = target.cachePath
		if (kind === 'cg')
			entry.depicts = {
				characters: need.characters ?? [],
				location: need.locationId,
			}
		else if (kind === 'background')
			entry.depicts = { characters: [], location: owner }
		else {
			entry.depicts = { characters: [owner] }
			if (reference?.stature !== undefined) entry.stature = reference.stature
		}
		return { need, entry, reference, candidate, owner, outfitId }
	})
	const registry: AssetRegistry = {
		formatVersion,
		entries: images.map(({ entry }) => entry),
	}
	return { context, images, result: { scenes, registry } }
}

export async function previewSelectedArt(
	project: DomainProject,
	input: Preview,
	plan: DirectionSaved,
) {
	previews.delete(project)
	const picked = selectGroups(input, plan)
	const { result } = await resolveSelection(project, input, plan, picked)
	if (picked.needs.length) previews.set(project, picked.proof)
	return result
}

export async function adoptSelectedArt(
	project: DomainProject,
	input: CommandInput<'direction.adoptArt'>,
	plan: DirectionSaved,
	finish: Finish,
	signal: AbortSignal,
) {
	const { workId, chapterId } = input
	const picked = selectGroups(input, plan)
	const ids = picked.needs.map((need) => need.assetId)
	if (!ids.length) invalid('请先选择需要新图的改动。')
	if (
		input.planId !== plan.art.planId ||
		input.revision !== plan.art.revision ||
		previews.get(project) !== picked.proof
	)
		invalid('要求、选段或草稿已变化，请重新预览。')
	const locks = [
		chapterResourceLockKey(workId, chapterId),
		...ids.map((id) => assetResourceLockKey(workId, id)),
	]
	return project.locks.withLocks(locks, () =>
		withWorkAssetRegistryLock(project, workId, async () => {
			signal.throwIfAborted()
			const { context, images, result } = await resolveSelection(
				project,
				input,
				plan,
				picked,
			)
			const { volumeId, selection, saved } = context
			const draft = checkDirectionDraft(project, selection, saved)
			const doc = projectFiles.assetRegistry({
				level: 'work',
				volumeId,
				workId,
			})
			const entries = (await project.readOptional(doc))?.entries ?? []
			const files = new Map<string, string | Uint8Array | null>(
				await finish(ids),
			)
			const promotions: (() => void)[] = []
			for (const {
				need,
				entry,
				reference,
				candidate,
				owner,
				outfitId,
			} of images) {
				signal.throwIfAborted()
				const { assetId, name, description } = need
				const formal = {
					...entry,
					path: activeAssetPath(volumeId, workId, assetId),
				}
				const promotion = await prepareNewAssetCandidateLocked(
					project,
					{
						workId,
						volumeId,
						assetId,
						signal,
						candidateId: candidate.candidateId,
						anchorId: need.kind === 'cg' ? chapterId : owner,
						depicts: formal.depicts,
						metadata: {
							name,
							description,
							chapterId,
							...(entry.type === 'expression' && { outfitId }),
						},
					},
					formal,
					reference,
				)
				for (const [path, bytes] of promotion.files) files.set(path, bytes)
				entries.push(formal)
				promotions.push(promotion.record)
			}
			files.set(
				doc.path,
				`${JSON.stringify({ formatVersion, entries }, null, '\t')}\n`,
			)
			let pendingMaterialization = false
			await commitDomainWrite(project, {
				files,
				signal,
				onPendingMaterialization() {
					pendingMaterialization = true
				},
				precondition() {
					draft.check()
					for (const { candidate } of images) {
						if (
							project.store.getAsset(workId, candidate.assetId) ||
							!isDeepStrictEqual(
								candidate,
								getAssetCandidate(project, candidate.candidateId, 'sample'),
							)
						)
							invalid('候选图已改变，请重新核对。')
					}
				},
				record() {
					for (const promote of promotions) promote()
					putDraft(project, {
						...draft.key,
						baseFields: { chapter: JSON.stringify(draft.base) },
						content: { scenes: result.scenes },
					})
				},
			})
			if (previews.get(project) === picked.proof) previews.delete(project)
			return { ...result, pendingMaterialization }
		}),
	)
}
