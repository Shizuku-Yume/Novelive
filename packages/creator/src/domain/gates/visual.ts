import type { Character } from '@novelive/format/model'
import {
	attemptIsCurrent,
	DomainAssetError,
	getAssetCandidate,
	type getAttempt,
	primaryStyle,
} from '../assets'
import { biblePage, eventOnlyLook } from '../bible'
import { adaptationChapters } from '../outline'
import type { AssetRecord, DomainProject } from '../project'

// 同一个批次可以画好几轮；监修只看每次回执的首图。
export function outfitPrimaryIds(
	project: DomainProject,
	workId: string,
	assetId: string,
) {
	const rows = project.database
		.prepare(`SELECT s.candidate_id,s.primary_id
		FROM asset_candidate c JOIN asset_candidate_sibling s USING(candidate_id)
		WHERE c.work_id=? AND c.asset_id=?`)
		.all(workId, assetId)
	return new Map(
		rows.map((row) => [String(row.candidate_id), String(row.primary_id)]),
	)
}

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
	const eventLooks = new Map<string, Character>()
	const singleLook = new Set<string>()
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
				if (character.costumes?.some((look) => look.eventOnly))
					eventLooks.set(character.id, character)
				if (!character.major) continue
				const costumes = character.costumes?.length
					? character.costumes
					: [{ id: 'default', description: '' }]
				let eligible = 0
				for (const costume of costumes) {
					if (costume.eventOnly) continue
					// 临时造型仍可上台，判断是否只有一套时也要算上。
					eligible++
					const reuse = 'reuse' in costume ? costume.reuse : character.reuse
					if (reuse === 'one-off') continue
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
				if (eligible === 1) singleLook.add(character.id)
			}
			cursor = page.nextCursor
		} while (cursor)
	}
	// 前面各卷带来的造型早就定过，不重审。编号对不上时，只有一套的角色仍是那一套。
	const eventOnly = (id: string, outfit: string) => {
		const character = eventLooks.get(id)
		return character && eventOnlyLook(character, outfit)
	}
	const carried = new Map<string, Set<string>>()
	for (const asset of assets) {
		if (asset.metadata.initialVisual !== false || asset.baseAssetId) continue
		const { characterId, outfitId } = outfitOwner(asset)
		if (eventOnly(characterId, outfitId)) continue
		if (asset.metadata.chapterId) {
			// 样片只定了被采用的那一套，不能让另一套新造型也免画。
			if (asset.status === 'drawn' && asset.currentContent)
				needed.delete(`${characterId}/${outfitId}`)
			continue
		}
		carried.set(
			characterId,
			(carried.get(characterId) ?? new Set()).add(outfitId),
		)
	}
	for (const [key, { characterId, outfitId }] of needed) {
		const looks = carried.get(characterId)
		if (
			looks?.has(outfitId) ||
			(looks?.size === 1 && singleLook.has(characterId))
		)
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
			eventOnly(characterId, outfitId) ||
			(!needed.has(key) &&
				(asset.metadata.chapterId || asset.metadata.initialVisual))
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
