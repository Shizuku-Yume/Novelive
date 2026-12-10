import type { Api, Model } from '@earendil-works/pi-ai'
import {
	type BiblePatch,
	formatVersion,
	type GlossaryPatch,
	projectFiles,
	type VolumeSkeleton,
} from '@novelive/format/model'
import type { AgentContext } from '../agent/index.js'
import { readIllustrationCropIndex } from '../import/wizard/illustration-crops'
import { buildTextModel, createTextStream } from '../models/text'
import { encodeProjectDocument, type Project } from '../project'
import { SourceIndex } from '../source-index'
import { usagePhase } from '../usage'
import { summarizeVolumeArcs } from './arcs'
import type { UnitOutcomeReporter, UnitOutcomeReporterImpl } from './batch'
import { clusterEntities, clusterSeed, previewEntities } from './cluster'
import { disambiguateClusters } from './disambiguate'
import { buildEntityCards, type RosterEntry } from './entity-card'
import { countDialogueLines, createSourceEvidence } from './evidence'
import {
	buildVisionModelTolerant,
	chapterProgress,
	hash,
	type SynthesisOptions,
	seriesChapterIds,
	synthesisFiles,
	synthesisInputFingerprint,
	type VolumeSynthesis,
} from './fingerprint'
import {
	adjudicateImportance,
	type ImportanceCandidate,
	importanceDropThreshold,
	importanceKeepThreshold,
	importanceMajorThreshold,
	importanceScore,
	maxMajorCharacters,
} from './importance'
import {
	applyPatches,
	bibleEntryBases,
	existing,
	PatchValidationError,
	readBible,
	readCommittedBible,
	validatePatch,
} from './patch'
import {
	deduplicateNewTerms,
	filterValidPatchItems,
	relationDedupeKey,
	type SynthesisFailure,
	uniqueVolumeId,
} from './patch-filter'
import { validateStylePatch } from './style-references'

/**
 * Volume synthesis orchestrator (spec §4.2): map-reduce over the volume's
 * chapter previews. Deterministic clustering (step 1) groups entity mentions;
 * ambiguous clusters are adjudicated concurrently (step 2); deterministic
 * importance scoring and borderline adjudication filter out incidental
 * mentions before card authoring (step 3); surviving and existing entities
 * get tool-equipped card-writing runs with scoped rosters (step 4); one
 * structured pass consolidates plot arcs, timeline, foreshadowing and
 * glossary terms (step 5); the resulting patch is validated and applied
 * through the deterministic merge machinery with confirmed-entry protection
 * and conflict quarantine (step 6).
 *
 * There is no volume-level checkpoint file any more: resume is the run
 * journal. Every model unit (one entity card, one disambiguation, one
 * importance shard, the arcs pass) is an independent run keyed by scope, so
 * re-running a volume reuses every completed unit whose inputs are unchanged
 * and re-runs exactly what edited previews or a changed bible invalidated —
 * no whole-volume retry loop.
 */

export async function synthesizeVolume(
	project: Project,
	volumeId: string,
	chapterIds: readonly string[],
	options: SynthesisOptions,
): Promise<VolumeSynthesis> {
	if (!chapterIds.length || new Set(chapterIds).size !== chapterIds.length)
		throw new Error('Synthesis requires distinct ordered chapter IDs')
	const model = buildTextModel(options.connection)
	const stream = createTextStream({ fetch: options.fetch })
	// Crop-bearing entity cards run on the vision connection (spec
	// 「插图人物参考」): only a vision-capable model can see the crop images,
	// and its identity is pinned into the whole-volume fingerprint (and, per
	// unit, into the journal input hash through the crop-bearing run's own
	// model), so changing the vision model re-authors exactly those cards.
	// Text-only units never touch it: it is built lazily at the card step.
	let visionModel: Model<Api> | undefined
	const ctx = {
		model,
		// The stream key follows the model the run actually targets: crop-bearing
		// card runs ride the vision connection, whose provider may differ from
		// the main synthesis connection's — keying every request off the main
		// connection would send the vision endpoint the wrong credential.
		stream: (current, context, streamOptions) =>
			usagePhase('synthesize', () =>
				stream(current, context, {
					...streamOptions,
					apiKey:
						current === visionModel && options.visionConnection
							? options.visionConnection.apiKey
							: options.connection.apiKey,
					signal: options.signal,
				} as Parameters<typeof stream>[2]),
			),
		apiKey: options.connection.apiKey,
		db: project.database,
		reuse: !options.rerun,
		signal: options.signal,
	} satisfies AgentContext
	const concurrency = Math.max(1, Math.floor(options.concurrency ?? 6))
	const incremental = options.incremental ?? false
	const files = synthesisFiles(volumeId)
	const provenance = await seriesChapterIds(project, volumeId, chapterIds)
	const chapterSet = new Set(chapterIds)
	const referenceChapterIds = (options.referenceChapterIds ?? []).filter(
		(id) => !chapterSet.has(id),
	)
	const referenceSet = new Set(referenceChapterIds)
	const allChapterIds = [...referenceChapterIds, ...chapterIds]
	const previews = await Promise.all(
		allChapterIds.map((id) => project.read(projectFiles.preview(id))),
	)
	if (previews.some((preview, i) => preview.chapterId !== allChapterIds[i]))
		throw new Error('Stored preview chapter ID does not match its file')
	const playablePreviews = previews.filter((preview) =>
		chapterSet.has(preview.chapterId),
	)
	const digest = await existing(() =>
		project.read(projectFiles.digest(volumeId)),
	)
	const bible = await readCommittedBible(project)
	const contextBible = options.scope
		? await readBible(project, options.scope)
		: bible
	const progress = chapterProgress(playablePreviews)
	const overview = digest?.summary.trim()
		? digest.summary.trim()
		: progress.map(({ progress: text }) => text).join('；')
	const skeleton: VolumeSkeleton = {
		formatVersion,
		volumeId,
		overview,
		chapters: progress,
	}
	const volume = await project.read(projectFiles.volume(volumeId))
	const workId = volume.workIds[0]
	if (!workId)
		throw new Error(
			`Volume ${volumeId} has no work; synthesis needs indexed source paragraphs`,
		)
	const index = new SourceIndex(project.database)
	// chapter.json paragraphIds feed playable chapters; omitted reference sections
	// (`origNNNN`) read their paragraph ids straight from SourceIndex so entity
	// card tools can cite and inspect deleted character-bio/lore pages verbatim.
	const chapterParagraphIds = [
		...referenceChapterIds.map((chapterId) => ({
			chapterId,
			paragraphIds: index.chapterParagraphIds(workId, chapterId),
		})),
		...(await Promise.all(
			chapterIds.map(async (chapterId) => ({
				chapterId,
				paragraphIds: (
					await project.read(
						projectFiles.chapter({ volumeId, workId, chapterId }),
					)
				).paragraphIds,
			})),
		)),
	]

	// --- Steps 1+2: deterministic clustering, concurrent disambiguation ---
	const observations = previewEntities(previews)
	const clustered = clusterEntities(observations, {
		existing: [
			...contextBible.character.map((entry) => ({
				kind: 'character' as const,
				id: entry.id,
				name: entry.name,
				aliases: entry.aliases,
			})),
			...contextBible.location.map((entry) => ({
				kind: 'location' as const,
				id: entry.id,
				name: entry.name,
				aliases: entry.variants?.map((variant) => variant.description) ?? [],
			})),
		],
		chapterOrder: allChapterIds,
	})
	const evidence = createSourceEvidence(index, workId)
	const volumeStats = { attempted: 0, succeeded: 0, errors: [] as unknown[] }
	const recordVolumeUnit: UnitOutcomeReporter = (
		outcome: 'ok' | 'degraded' | 'error',
		error?: unknown,
	) => {
		volumeStats.attempted++
		if (outcome === 'ok') volumeStats.succeeded++
		else if (outcome === 'error') volumeStats.errors.push(error)
		options.progress?.onUnit?.(outcome)
	}
	options.progress?.onStep?.('disambiguate')
	const { clusters, verdicts: disambiguationVerdicts } =
		await disambiguateClusters(
			clustered,
			{
				language: options.language,
				...(workId !== undefined ? { workId } : {}),
				volumeId,
				chapterOrder: chapterIds,
				excerpts: (member) =>
					member.paragraphIds
						.slice(0, 3)
						.map((paragraphId) => ({
							paragraphId,
							text: evidence.read(
								`${member.chapterId}:${member.name}`,
								member.chapterId,
								paragraphId,
							),
						}))
						.filter((entry) => entry.text),
			},
			ctx,
			{ concurrency, onUnitOutcome: recordVolumeUnit },
		)
	const seeds = clusters.map(clusterSeed)

	const existingEntities = [
		...contextBible.character.map((entry) => ({
			id: entry.id,
			kind: 'character' as const,
			name: entry.name,
			aliases: entry.aliases,
			...(entry.identity ? { description: entry.identity } : {}),
			...(entry.major !== undefined ? { major: entry.major } : {}),
			status: entry.status,
			...(entry.firstSeenChapter
				? { firstSeenChapter: entry.firstSeenChapter }
				: {}),
		})),
		...contextBible.location.map((entry) => ({
			id: entry.id,
			kind: 'location' as const,
			name: entry.name,
			...(entry.variants?.length
				? { aliases: entry.variants.map((variant) => variant.description) }
				: {}),
			...(entry.description ? { description: entry.description } : {}),
			status: entry.status,
			...(entry.firstSeenChapter
				? { firstSeenChapter: entry.firstSeenChapter }
				: {}),
		})),
	]
	const existingEntityKeys = new Set(
		existingEntities.map((entry) => `${entry.kind}:${entry.id}`),
	)

	const dialogueLinesBySeed = countDialogueLines(
		seeds,
		existingEntityKeys,
		evidence,
	)

	options.progress?.onStep?.('importance')
	// --- Step 3: deterministic importance + concurrent adjudication (before cards) ---
	const decisions = new Map<string, { keep: boolean; reason?: string }>()
	const scoresById = new Map<string, number>()
	const borderline: ImportanceCandidate[] = []
	for (const seed of seeds) {
		if (existingEntityKeys.has(`${seed.kind}:${seed.id}`)) continue
		const signals = {
			chapters: seed.chapters.length,
			paragraphs: seed.evidence.length,
			dialogueLines: dialogueLinesBySeed.get(seed.id) ?? 0,
		}
		const facts = seed.descriptions.map(({ text }) => text).slice(0, 4)
		const candidate: ImportanceCandidate = {
			id: seed.id,
			kind: seed.kind,
			name: seed.name,
			signals,
			facts,
		}
		const score = importanceScore(signals, chapterIds.length)
		scoresById.set(seed.id, score)
		if (score >= importanceKeepThreshold) {
			decisions.set(candidate.id, { keep: true })
		} else if (score < importanceDropThreshold) {
			decisions.set(candidate.id, { keep: false })
		} else {
			borderline.push(candidate)
		}
	}
	const importance = await adjudicateImportance(
		borderline,
		progress,
		{
			language: options.language,
			requirements: options.requirements ?? '',
			volumeId,
			...(workId !== undefined ? { workId } : {}),
		},
		ctx,
		{ concurrency, onUnitOutcome: recordVolumeUnit },
	)
	for (const [id, verdict] of importance.verdicts) decisions.set(id, verdict)
	// Unanswered candidates are not a decision: they are excluded from card
	// authoring and the applied patch, and carried with their failure reason
	// in the volume result failures like every other degraded unit.
	const keptSeeds = seeds.filter((seed) => {
		const isExisting = existingEntityKeys.has(`${seed.kind}:${seed.id}`)
		return isExisting || decisions.get(seed.id)?.keep === true
	})
	const skipped = seeds.length - keptSeeds.length

	options.progress?.onStep?.('cards')
	// --- Step 4: per-entity card authoring (kept + existing entities only) ---
	// Illustration crops (spec「插图人物参考」): characters the crop pass
	// recognized get their card written over the cropped full-body and face
	// references. Crop index entries are keyed by bible id, the same ids the
	// seeds carry, so the lookup is direct. No index on disk (older projects,
	// text-only imports) reads as undefined — text-only cards, as before.
	const cropIndex = await readIllustrationCropIndex(project)
	const cardCrops: Record<string, { fullBody: string; face: string }> = {}
	for (const character of cropIndex?.characters ?? [])
		cardCrops[character.characterId] = {
			fullBody: character.bodyCropPath,
			face: character.faceCropPath,
		}
	// The vision model is built only when the crop index actually offers
	// crops: a text-only synthesis never constructs it, so the vision
	// connection's own validation (a broken vision endpoint) can never fail
	// a volume that has no crop-bearing cards to author. And when crops do
	// exist, an unbuildable vision connection degrades exactly like a missing
	// one — the crop-bearing units surface typed per-entity failures instead
	// of failing the whole volume, mirroring the crop pass's own
	// degrade-not-fail convention for the same broken configuration.
	visionModel = buildVisionModelTolerant(
		options.visionConnection,
		Object.keys(cardCrops).length > 0,
	)
	const existingNameByKey = new Map(
		existingEntities.map((entry) => [`${entry.kind}:${entry.id}`, entry.name]),
	)
	const roster: RosterEntry[] = [
		...new Map<string, RosterEntry>(
			[
				...contextBible.character.map((entry) => ({
					id: entry.id,
					kind: 'character' as const,
					name: entry.name,
				})),
				...contextBible.location.map((entry) => ({
					id: entry.id,
					kind: 'location' as const,
					name: entry.name,
				})),
				...keptSeeds.map((seed) => ({
					id: seed.id,
					kind: seed.kind,
					name: existingNameByKey.get(`${seed.kind}:${seed.id}`) ?? seed.name,
					chapters: seed.chapters,
				})),
			].map((entry) => [entry.id, entry]),
		).values(),
	]
	const cardStats = { attempted: 0, succeeded: 0, errors: [] as unknown[] }
	const recordCardUnit: UnitOutcomeReporterImpl = (outcome, error) => {
		cardStats.attempted++
		if (outcome === 'error') {
			cardStats.errors.push(error)
			recordVolumeUnit('error', error)
		} else {
			if (outcome === 'ok') cardStats.succeeded++
			recordVolumeUnit(outcome)
		}
	}
	const cards = await buildEntityCards(
		{
			language: options.language,
			workId,
			volumeId,
			chapterIds: allChapterIds,
			paragraphIds: chapterParagraphIds,
			entities: keptSeeds,
			previews,
			roster,
			existingEntities,
			...(Object.keys(cardCrops).length ? { crops: cardCrops } : {}),
		},
		{
			sourceIndex: index,
			project,
			visionModel,
		},
		ctx,
		{
			concurrency,
			onUnitOutcome: recordCardUnit,
		},
	)
	// Every card failed and at least one failure was a transport/model error:
	// the service is not answering, so stop before spending the arcs call.
	if (
		keptSeeds.length > 0 &&
		cardStats.succeeded === 0 &&
		cardStats.errors.length > 0
	)
		throw cardStats.errors[0]
	options.progress?.onStep?.('arcs')
	// --- Step 5: plot arcs + volume-level timeline/foreshadowing ---
	const arcs = await summarizeVolumeArcs(
		{
			language: options.language,
			requirements: options.requirements ?? '',
			volumeId,
			digest: digest?.summary ?? '',
			previousDigests: (options.previousDigests ?? []).map(
				(digestEntry) => digestEntry.summary,
			),
			chapters: progress,
			timelineNotes: playablePreviews.flatMap((preview) =>
				preview.timelineNotes.map((text) => ({
					chapterId: preview.chapterId,
					text,
				})),
			),
			foreshadowingHints: playablePreviews.flatMap((preview) =>
				preview.foreshadowingHints.map((text) => ({
					chapterId: preview.chapterId,
					text,
				})),
			),
			openForeshadowing: contextBible.foreshadowing
				.filter((entry) => entry.resolvedChapter === undefined)
				.map((entry) => ({
					id: entry.id,
					description: entry.description,
					plantedChapter: entry.plantedChapter ?? '',
				})),
			existingGlossary: contextBible.glossary.map((term) => ({
				id: term.id,
				original: term.original,
				written: term.written,
			})),
		},
		ctx,
		{
			...(workId !== undefined ? { workId } : {}),
			onUnitOutcome: recordVolumeUnit,
		},
	)
	if (volumeStats.attempted > 0 && volumeStats.succeeded === 0) {
		if (volumeStats.errors.length) throw volumeStats.errors[0]
		throw new Error(
			`Synthesis of volume ${volumeId} produced no usable unit: all ${volumeStats.attempted} units were degraded (policy-blocked, escalated, or missing capability)`,
		)
	}

	// --- Assembly: cards + arcs into one patch ---
	// Only top-tier new characters (score >= importanceMajorThreshold, capped
	// relative to volume length) are promoted to major: true. Existing bible
	// entries keep whatever major flag they already carry.
	const succeededCharacterIds = new Set(
		cards.entries
			.filter((entry) => entry.kind === 'character')
			.map((entry) => entry.entityId),
	)
	const majorCandidateSeeds = keptSeeds
		.map((seed, index) => ({
			seed,
			index,
			score: scoresById.get(seed.id) ?? 0,
		}))
		.filter(
			({ seed, score }) =>
				seed.kind === 'character' &&
				!existingEntityKeys.has(`character:${seed.id}`) &&
				succeededCharacterIds.has(seed.id) &&
				score >= importanceMajorThreshold,
		)
		.sort(
			(a, b) =>
				b.score - a.score ||
				b.seed.evidence.length - a.seed.evidence.length ||
				b.seed.chapters.length - a.seed.chapters.length ||
				a.index - b.index,
		)
	const majorCharacterIds = new Set(
		majorCandidateSeeds
			.slice(0, maxMajorCharacters(chapterIds.length))
			.map(({ seed }) => seed.id),
	)
	const keptEntityIds = new Set<string>()
	const seedFirstPlayable = new Map(
		keptSeeds.map((seed) => [
			`${seed.kind}:${seed.id}`,
			seed.chapters.find((id) => chapterSet.has(id)) ?? chapterIds[0],
		]),
	)
	const mapPlayableChapter = (
		id: string | undefined,
		fallback: string,
	): string | undefined =>
		id !== undefined && referenceSet.has(id) ? fallback : id
	const cardPatch: BiblePatch = []
	for (const entry of cards.entries) {
		const isExisting = existingEntityKeys.has(`${entry.kind}:${entry.entityId}`)
		keptEntityIds.add(entry.entityId)
		const isMajor = !isExisting && majorCharacterIds.has(entry.entityId)
		const fallbackChapter =
			seedFirstPlayable.get(`${entry.kind}:${entry.entityId}`) ?? chapterIds[0]
		cardPatch.push(
			...entry.patch.map((item) => {
				let next = item
				if (
					referenceSet.size > 0 &&
					next.op !== 'delete' &&
					next.op !== 'none'
				) {
					const base = {
						...next.entry,
						...(next.entry.firstSeenChapter !== undefined
							? {
									firstSeenChapter: mapPlayableChapter(
										next.entry.firstSeenChapter,
										fallbackChapter,
									),
								}
							: {}),
						...(next.entry.revealedChapter !== undefined
							? {
									revealedChapter: mapPlayableChapter(
										next.entry.revealedChapter,
										fallbackChapter,
									),
								}
							: {}),
					}
					if (next.kind === 'character') {
						next = {
							...next,
							entry: {
								...base,
								...(next.entry.knows
									? {
											knows: next.entry.knows.map((fact) => ({
												...fact,
												chapterId:
													mapPlayableChapter(fact.chapterId, fallbackChapter) ??
													fallbackChapter,
											})),
										}
									: {}),
								...(next.entry.costumes
									? {
											costumes: next.entry.costumes.map((costume) => ({
												...costume,
												...(costume.fromChapter !== undefined
													? {
															fromChapter: mapPlayableChapter(
																costume.fromChapter,
																fallbackChapter,
															),
														}
													: {}),
											})),
										}
									: {}),
							},
						} as BiblePatch[number]
					} else {
						next = { ...next, entry: base } as BiblePatch[number]
					}
				}
				return isMajor &&
					next.op === 'add' &&
					next.kind === 'character' &&
					next.entry.id === entry.entityId
					? ({
							...next,
							entry: { ...next.entry, major: true },
						} as BiblePatch[number])
					: next
			}),
		)
	}
	const survivingCharacterIds = new Set([
		...bible.character.map((entry) => entry.id),
		...seeds.flatMap((seed) =>
			seed.kind === 'character' && keptEntityIds.has(seed.id) ? [seed.id] : [],
		),
	])
	const existingRelations = [
		...contextBible.relation,
		...bible.relation.filter(
			(entry) => !contextBible.relation.some((prior) => prior.id === entry.id),
		),
	]
	const existingRelationKeys = new Map(
		existingRelations.map((entry) => [
			relationDedupeKey(entry.from, entry.to, entry.description),
			entry,
		]),
	)
	const usedRelationIds = new Set(existingRelations.map((entry) => entry.id))
	const seenRelations = new Set<string>()
	const entityPatch = cardPatch.flatMap((item): BiblePatch => {
		// Relations referencing a dropped new entity are dropped with it, and
		// duplicate or reciprocal ties across cards collapse deterministically;
		// address references to dropped characters are pruned, mirroring the
		// the removed selectAdditions cleanup.
		if (item.kind === 'relation') {
			if (
				!survivingCharacterIds.has(item.entry.from) ||
				!survivingCharacterIds.has(item.entry.to)
			)
				return []
			const key = relationDedupeKey(
				item.entry.from,
				item.entry.to,
				item.entry.description,
			)
			const existingRelation = existingRelationKeys.get(key)
			if (existingRelation && existingRelation.id !== item.entry.id) return []
			if (seenRelations.has(key)) return []
			seenRelations.add(key)
			if (existingRelation && existingRelation.id === item.entry.id) {
				if (
					existingRelation.from === item.entry.from &&
					existingRelation.to === item.entry.to &&
					existingRelation.description === item.entry.description
				)
					return [item]
				return []
			}
			if (usedRelationIds.has(item.entry.id)) {
				const id = uniqueVolumeId(item.entry.id, volumeId, usedRelationIds)
				return [
					{
						...item,
						entry: { ...item.entry, id },
					} as BiblePatch[number],
				]
			}
			usedRelationIds.add(item.entry.id)
		}
		if (item.kind === 'character' && item.entry.addresses?.length) {
			const addresses = item.entry.addresses.filter((address) =>
				survivingCharacterIds.has(address.speakerId),
			)
			if (addresses.length !== item.entry.addresses.length)
				return [
					{
						...item,
						entry: { ...item.entry, addresses },
					} as BiblePatch[number],
				]
		}
		return [item]
	})
	if (arcs.status === 'ok' || arcs.status === 'partial') {
		const usedTimelineIds = new Set([
			...bible.timeline.map((entry) => entry.id),
			...contextBible.timeline.map((entry) => entry.id),
		])
		const seenTimelineChapters = new Set<string>()
		for (const entry of arcs.value.timeline) {
			if (seenTimelineChapters.has(entry.chapterId)) continue
			seenTimelineChapters.add(entry.chapterId)
			const priorEntry =
				bible.timeline.find((prior) => prior.chapterId === entry.chapterId) ??
				contextBible.timeline.find(
					(prior) => prior.chapterId === entry.chapterId,
				)
			const id = priorEntry
				? priorEntry.id
				: uniqueVolumeId(entry.id, volumeId, usedTimelineIds)
			usedTimelineIds.add(id)
			entityPatch.push({
				kind: 'timeline',
				op: priorEntry ? 'update' : 'add',
				entry: {
					id,
					status: 'candidate',
					chapterId: entry.chapterId,
					event: entry.event,
					...(entry.storyTime ? { storyTime: entry.storyTime } : {}),
					firstSeenChapter: entry.chapterId,
				},
			} as BiblePatch[number])
		}
		const allExistingForeshadowing = [
			...contextBible.foreshadowing,
			...bible.foreshadowing.filter(
				(entry) =>
					!contextBible.foreshadowing.some((prior) => prior.id === entry.id),
			),
		]
		const usedForeshadowingIds = new Set(
			allExistingForeshadowing.map((entry) => entry.id),
		)
		const seenForeshadowingIds = new Set<string>()
		for (const entry of arcs.value.foreshadowing) {
			if (seenForeshadowingIds.has(entry.id)) continue
			seenForeshadowingIds.add(entry.id)
			const exactPrior = allExistingForeshadowing.find(
				(prior) =>
					prior.id === entry.id &&
					prior.plantedChapter === entry.plantedChapter,
			)
			const namespacedPrefix = `${entry.id}-${volumeId}`
			const namespacedPrior =
				!exactPrior && usedForeshadowingIds.has(entry.id)
					? allExistingForeshadowing.find(
							(prior) =>
								(prior.id === namespacedPrefix ||
									(prior.id.startsWith(`${namespacedPrefix}-`) &&
										/^\d+$/.test(
											prior.id.slice(namespacedPrefix.length + 1),
										))) &&
								prior.plantedChapter === entry.plantedChapter,
						)
					: undefined
			const priorEntry = exactPrior ?? namespacedPrior
			const id = priorEntry
				? priorEntry.id
				: uniqueVolumeId(entry.id, volumeId, usedForeshadowingIds)
			usedForeshadowingIds.add(id)
			// An update carries the prior entry's chapter metadata forward:
			// fabricating firstSeenChapter from the planted chapter would invent
			// a fact validatePatch must reject when the planting chapter is not
			// part of this volume (a cross-volume resolution), and the merge
			// never lets a candidate rewrite firstSeenChapter anyway.
			const firstSeenChapter = priorEntry
				? priorEntry.firstSeenChapter
				: entry.plantedChapter
			const revealedChapter = priorEntry
				? (entry.resolvedChapter ?? priorEntry.revealedChapter)
				: entry.resolvedChapter
			entityPatch.push({
				kind: 'foreshadowing',
				op: priorEntry ? 'update' : 'add',
				entry: {
					id,
					status: 'candidate',
					description: entry.description,
					plantedChapter: entry.plantedChapter,
					...(entry.resolvedChapter
						? { resolvedChapter: entry.resolvedChapter }
						: {}),
					...(firstSeenChapter ? { firstSeenChapter } : {}),
					...(revealedChapter ? { revealedChapter } : {}),
				},
			} as BiblePatch[number])
		}
	}

	// --- Step 6: validate, apply, quarantine conflicts ---
	// Glossary terms come out of the volume-level consolidation pass (step 5);
	// terms already in the bible were excluded during verification, so what
	// remains are fresh candidates. Deterministic dedupe collapses spelling
	// variants across the volume.
	const glossaryPatch: GlossaryPatch = deduplicateNewTerms(
		arcs.status === 'ok' || arcs.status === 'partial'
			? arcs.value.glossary.map((term) => ({
					id: term.id,
					status: 'candidate' as const,
					original: term.original,
					written: term.written,
					...(term.pronunciation ? { pronunciation: term.pronunciation } : {}),
					category: term.category,
					...(term.note ? { note: term.note } : {}),
					firstSeenChapter: term.firstSeenChapter,
				}))
			: [],
		bible.glossary,
	)
	const validationFailures: SynthesisFailure[] = []
	let patch = await validateStylePatch(project, entityPatch)
	try {
		validatePatch(
			bible,
			patch,
			glossaryPatch,
			chapterSet,
			provenance,
			incremental,
		)
	} catch (error) {
		if (!(error instanceof PatchValidationError)) throw error
		const filtered = filterValidPatchItems(
			volumeId,
			bible,
			patch,
			glossaryPatch,
			chapterSet,
			provenance,
			incremental,
		)
		patch = filtered.patch
		validationFailures.push(...filtered.failures)
	}
	const failures: SynthesisFailure[] = [
		...disambiguationVerdicts
			.filter((verdict) => verdict.outcome === 'kept-on-failure')
			.map((verdict) => ({
				entityId: verdict.clusterId,
				kind: 'disambiguation',
				status: 'kept-on-failure',
				reason: verdict.reason,
			})),
		...importance.unresolved.map((entry) => ({
			entityId: entry.id,
			kind: 'importance',
			status: 'unresolved',
			reason: entry.reason,
		})),
		...cards.failures.map((failure) => ({
			entityId: failure.entityId,
			kind: failure.kind,
			status: failure.status,
			reason: failure.reason,
		})),
		...validationFailures,
		...evidence.failures,
	]
	if (arcs.status === 'failed')
		failures.push({
			entityId: volumeId,
			kind: 'volume-arcs',
			status: 'failed',
			reason: arcs.reason,
		})
	let result!: VolumeSynthesis
	await applyPatches(
		project,
		patch,
		glossaryPatch,
		chapterSet,
		provenance,
		(
			mergedBible,
			{ conflicts, glossaryConflicts, consolidated },
			output,
			publishedBible,
		) => {
			options.signal?.throwIfAborted()
			result = {
				...skeleton,
				biblePatch: patch.flatMap((item) => {
					const merged = consolidated?.get(item)
					return merged === null ? [] : [merged ?? item]
				}),
				glossaryPatch,
				conflicts,
				glossaryConflicts,
				...(arcs.status === 'ok' || arcs.status === 'partial'
					? { arcs: arcs.value.arcs }
					: {}),
				...(failures.length ? { failures } : {}),
				...(skipped > 0 ? { skipped } : {}),
				bibleRevision: hash(publishedBible),
				bibleBase: bibleEntryBases(mergedBible),
				baseVersion: 1,
				inputFingerprint: synthesisInputFingerprint({
					previews,
					digestSummary: digest?.summary.trim() ?? '',
					previousDigests: options.previousDigests,
					language: options.language,
					requirements: options.requirements,
					model,
					// The exact model object the card step built (or didn't): a
					// crop-free volume never pins the vision connection, and an
					// unbuildable one degrades to no-pin rather than failing the
					// volume write — symmetric with the reuse path.
					...(visionModel ? { visionModel } : {}),
					incremental,
					// The crop pins recorded here are exactly what this run's card
					// inputs carried: re-computing the fingerprint against the current
					// crop index invalidates the whole-volume reuse exactly once when
					// crops land or change.
					cropPins: cropIndex?.characters,
				}),
			}
			const skeletonFile = projectFiles.skeleton(volumeId)
			output.set(
				skeletonFile.path,
				encodeProjectDocument(skeletonFile, skeleton),
			)
			output.set(files.result.path, encodeProjectDocument(files.result, result))
			return options.commitPublication
		},
	)
	// 失效通知必须在审计写批次落盘之后发出：在事务回调里发布会让界面
	// 读到提交前的旧文件。此处补丁文件已物化，open 的设定页重读即见新条目。
	options.notifyPublication?.(volumeId)
	return result
}
