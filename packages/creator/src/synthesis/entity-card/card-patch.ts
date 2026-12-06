import { createHash } from 'node:crypto'
import type { BiblePatch, ParagraphRef } from '@novelive/format/model'
import { type EntitySeed, entitySlug } from '../cluster.js'
import type { EntityCardSubmission } from './card-schema.js'
import type { ExistingEntity } from './types.js'

function dropEmpty<T extends Record<string, unknown>>(record: T): T {
	for (const key of Object.keys(record))
		if (record[key] === undefined) delete record[key]
	return record
}
/**
 * The kernel merges repeated finish submissions by concatenating arrays, so
 * corrected resubmissions duplicate items the first attempt already got
 * accepted. Patch assembly dedupes deterministically — first occurrence
 * wins, matching the per-submission dedupe in verify.
 */
function uniqueBy<T>(items: readonly T[], key: (item: T) => string): T[] {
	const seen = new Set<string>()
	return items.filter((item) => {
		const token = key(item)
		if (seen.has(token)) return false
		seen.add(token)
		return true
	})
}

function uniqueVariantId(alias: string, used: Set<string>): string {
	const base =
		entitySlug(alias) ||
		`x${createHash('sha256').update(alias).digest('hex').slice(0, 10)}`
	let id = base
	let suffix = 2
	while (used.has(id)) id = `${base}-${suffix++}`
	used.add(id)
	return id
}

/**
 * Assemble the deterministic bible patch for one verified card. The entity
 * entry op is `add` for fresh ids, `update` when the entity anchors an
 * existing bible entry; relations are `add` proposals with deterministic
 * ids, emitted only when the target resolves to a roster id (unresolved
 * named relations stay in the prose description instead).
 *
 * The visual card folds into the bible's existing `appearance` shape —
 * `anchorFeatures` (2–3 anchors) and `keyColors` — rather than inventing a
 * parallel structure (spec §3: reuse fields that already express the same
 * information). The required appearance `description` stays empty when
 * anchors exist: joining the anchors into it would make the image-prompt
 * appearance lock state every anchor twice, and a structured visual card does
 * not fall back to unrelated identity prose. Without anchors the card
 * description is still the only available visual lead.
 *
 * `figure` (task 01's person tags) passes straight through: the model
 * derives it from the source text and the drawing pipeline matches style
 * references against it.
 *
 * `cropRun` tells the writer whether this card was authored with crop
 * images in its input — the fallback granularity of the appearance
 * per-field provenance (`appearance.sources`) when the model did not
 * declare `visual.sources` itself (spec「外形卡字段标明来自插图还是
 * 原文」; crop-bearing cards follow the illustration for what it shows,
 * text-only cards never saw an image).
 */
export function cardPatch(
	seed: EntitySeed,
	card: EntityCardSubmission,
	existing: ExistingEntity | undefined,
	cropRun = false,
): BiblePatch {
	const evidence: ParagraphRef[] = uniqueBy(
		card.evidence.map((ref) => ({
			chapterId: ref.chapterId,
			paragraphId: ref.paragraphId,
		})),
		(ref) => `${ref.chapterId} ${ref.paragraphId}`,
	)
	const status = existing?.status ?? 'candidate'
	const firstSeenChapter = existing?.firstSeenChapter ?? seed.chapters[0]
	const patch: BiblePatch = []

	if (seed.kind === 'character') {
		const character: Record<string, unknown> = {
			id: seed.id,
			status,
			name: seed.name,
			aliases: uniqueBy(card.aliases, (alias) => alias),
			identity: card.description,
			...(card.personality !== undefined
				? { personality: card.personality }
				: {}),
			...(card.figure &&
			(card.figure.gender !== undefined || card.figure.age !== undefined)
				? {
						figure: dropEmpty({
							gender: card.figure.gender,
							age: card.figure.age,
						}),
					}
				: {}),
			...(existing?.major !== undefined ? { major: existing.major } : {}),
			...(firstSeenChapter ? { firstSeenChapter } : {}),
			...(evidence.length ? { evidence } : {}),
		}
		if (card.voice?.samples.length)
			character.voice = dropEmpty({
				samples: uniqueBy(
					card.voice.samples.map((sample) => ({
						paragraphId: sample.paragraphId,
						quote: sample.quote,
					})),
					(sample) => `${sample.paragraphId} ${sample.quote}`,
				),
				notes: card.voice.notes,
			})
		if (card.visual) {
			const anchors = uniqueBy(card.visual.anchors, (anchor) => anchor)
			// 逐字段来源（spec「外形卡字段标明来自插图还是原文」）：写作端按
			// 这张卡有没有裁图输入整体兜底——裁图卡的视觉字段以插图为准
			// （crop-rules：看得见的细节以插图为准），纯文字卡全部来自原文。
			// 粒度诚实到卡片级：逐字段更细的真相（哪个颜色插图没体现、保留
			// 了原文）只有模型知道，而提示词/输出 schema 要求模型逐字段声明
			// 会改动工具 parameters、失效全部 entity-card 磁带——留作下一轮
			// 录制时的契约扩展（见任务 08 Notes）。
			const fallback: 'illustration' | 'text' = cropRun
				? 'illustration'
				: 'text'
			character.appearance = dropEmpty({
				description: anchors.length ? '' : card.description,
				anchorFeatures: anchors.length ? anchors.slice(0, 3) : undefined,
				keyColors: card.visual.colors
					? dropEmpty({
							hair: card.visual.colors.hair,
							eyes: card.visual.colors.eyes,
							clothing: card.visual.colors.outfit,
						})
					: undefined,
				sources: dropEmpty({
					description: fallback,
					hair: card.visual.colors?.hair ? fallback : undefined,
					eyes: card.visual.colors?.eyes ? fallback : undefined,
					clothing: card.visual.colors?.outfit ? fallback : undefined,
				}),
			})
			// Costumes are additive attire facts, not fixed identity: the bible
			// merge protects confirmed entries wholesale (the owner picks the
			// costume art at the visual gate) while candidate entries accumulate
			// attire across submissions and volumes.
			const costumes = uniqueBy(
				(card.visual.costumes ?? []).map((costume) =>
					dropEmpty({
						id: costume.id,
						description: costume.description,
						fromChapter:
							costume.fromChapter ?? (existing ? undefined : firstSeenChapter),
					}),
				),
				(costume) => costume.id,
			)
			if (costumes.length) character.costumes = costumes
		}
		patch.push({
			kind: 'character',
			op: existing ? 'update' : 'add',
			entry: character,
		} as unknown as BiblePatch[number])
	} else {
		const usedVariantIds = new Set<string>()
		const variants = uniqueBy(
			card.aliases
				.map((alias) => alias.trim())
				.filter((alias) => alias && alias !== seed.name),
			(alias) => alias,
		).map((alias) => ({
			id: uniqueVariantId(alias, usedVariantIds),
			description: alias,
		}))
		patch.push({
			kind: 'location',
			op: existing ? 'update' : 'add',
			entry: dropEmpty({
				id: seed.id,
				status,
				name: seed.name,
				description: card.description,
				variants: variants.length ? variants : undefined,
				firstSeenChapter,
				evidence: evidence.length ? evidence : undefined,
			}),
		} as unknown as BiblePatch[number])
	}

	const relations = uniqueBy(
		card.relations.filter((relation) => relation.targetId !== undefined),
		(relation) => `${relation.targetId} ${relation.description}`,
	)
	for (const [index, relation] of relations.entries()) {
		patch.push({
			kind: 'relation',
			op: 'add',
			entry: dropEmpty({
				id: `rel-${seed.id}-${index + 1}`,
				status: 'candidate',
				from: seed.id,
				to: relation.targetId,
				description: relation.description,
				firstSeenChapter: relation.evidence[0]?.chapterId ?? seed.chapters[0],
			}),
		} as unknown as BiblePatch[number])
	}
	return patch
}
