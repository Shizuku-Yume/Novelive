import {
	attemptIsCurrent,
	DomainAssetError,
	getAssetCandidate,
	type getAttempt,
	primaryStyle,
} from '../assets'
import { biblePage } from '../bible'
import { adaptationChapters } from '../outline'
import type { AssetRecord, DomainProject } from '../project'

export function outfitOwner(asset: AssetRecord) {
	const [character, outfit] = asset.assetId.split('/')
	return {
		characterId:
			typeof asset.metadata.characterId === 'string'
				? asset.metadata.characterId
				: character,
		outfitId:
			typeof asset.metadata.outfitId === 'string'
				? asset.metadata.outfitId
				: outfit,
	}
}

// 首章按参与改编的原书章序取，沿用设定集的继承、首次登场及服装生效范围。
// 登记表只能说明哪些图已经有了，不能决定哪些主要角色需要出图。
export function initialOutfits(
	project: DomainProject,
	workId: string,
	assets = project.store.listAssets(workId, { kind: 'character' }),
) {
	const needed = new Map<
		string,
		{ characterId: string; outfitId: string; description: string }
	>()
	const first = adaptationChapters(project, workId)[0]
	if (first) {
		let cursor: string | null = null
		do {
			const page = biblePage(project, {
				workId,
				volumeId: first.volumeId,
				throughChapterId: first.chapterId,
				domain: 'character',
				...(cursor ? { cursor } : {}),
			})
			for (const character of page.resolved.character) {
				if (!character.major) continue
				const costumes = character.costumes?.length
					? character.costumes
					: [{ id: 'default', description: '' }]
				for (const costume of costumes) {
					needed.set(`${character.id}/${costume.id}`, {
						characterId: character.id,
						outfitId: costume.id,
						description: [
							character.name,
							character.appearance?.description,
							costume.description,
						]
							.filter(Boolean)
							.join('；'),
					})
				}
			}
			cursor = page.nextCursor
		} while (cursor)
	}
	// 前面各卷带来的造型早就定过，不重审。编号对不上时，只有一套的角色仍是那一套。
	const carried = new Map<string, Set<string>>()
	for (const asset of assets) {
		if (asset.metadata.initialVisual !== false || asset.baseAssetId) continue
		const { characterId, outfitId } = outfitOwner(asset)
		carried.set(
			characterId,
			(carried.get(characterId) ?? new Set()).add(outfitId),
		)
	}
	for (const [characterId, looks] of carried) {
		const own = [...needed].filter(([, n]) => n.characterId === characterId)
		for (const [key, { outfitId }] of own)
			if (looks.has(outfitId) || (own.length === 1 && looks.size === 1))
				needed.delete(key)
	}
	// 已有基准图按「角色 / 造型」复用；保留单独交给首章门禁的候选。
	const existing = new Map<string, AssetRecord>()
	for (const asset of assets) {
		if (asset.kind !== 'character' || asset.baseAssetId) continue
		const { characterId, outfitId } = outfitOwner(asset)
		const key = `${characterId}/${outfitId}`
		if (
			asset.metadata.initialVisual === false ||
			(!needed.has(key) &&
				asset.metadata.chapterId &&
				!asset.metadata.initialVisual)
		)
			continue
		if (!existing.has(key) || asset.assetId === `${key}/neutral`)
			existing.set(key, asset)
	}
	for (const key of existing.keys()) needed.delete(key)
	return { outfits: [...existing.values()], missing: [...needed.values()] }
}

// 验收只给候选记结论；正式文件、登记表与版本号由造型决定一次写入。
export function retainOutfitCandidate(
	project: DomainProject,
	attempt: ReturnType<typeof getAttempt>,
	candidateId: string,
	summary?: string,
) {
	const { workId } = attempt
	const candidate = getAssetCandidate(project, candidateId)
	if (
		!attemptIsCurrent(project, attempt) ||
		!candidate ||
		candidate.state !== 'pending' ||
		candidate.candidateId !== attempt.candidateId ||
		candidate.workId !== workId ||
		candidate.assetId !== attempt.assetId ||
		candidate.targetRevision !==
			project.store.getAsset(workId, attempt.assetId)?.revision ||
		candidate.styleRef?.contentId !==
			primaryStyle(project, workId)?.currentContent?.contentId
	)
		throw new DomainAssetError(
			'candidate_stale',
			'造型候选或画风已变化，请重新核对。',
			candidateId,
		)
	if (summary)
		project.database
			.prepare(
				"UPDATE asset_candidate SET inspection_summary=? WHERE candidate_id=? AND state='pending'",
			)
			.run(summary, candidateId)
	return candidate
}
