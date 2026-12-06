import type { Api, Model } from '@earendil-works/pi-ai'
import {
	type AgentContext,
	type RunResult,
	runAgent,
} from '../../agent/index.js'
import type { Project } from '../../project/index.js'
import type { SourceIndex } from '../../source-index/index.js'
import {
	isFatalRunError,
	runSynthesisBatch,
	type UnitOutcomeReporter,
} from '../batch.js'
import type { EntitySeed } from '../cluster.js'
import {
	type EntityCardToolInput,
	entityCardTools,
	excerpt,
} from '../entity-card-tools.js'
import { type CardAgentInput, emptyCropSha } from './agent-input.js'
import { cardPatch } from './card-patch.js'
import type { EntityCardSubmission } from './card-schema.js'
import { type CropPayloads, cardSpec } from './card-spec.js'
import { loadCropImages } from './crop-images.js'
import { scopeCardRoster } from './roster.js'
import type {
	EntityCardEntry,
	EntityCardFailure,
	EntityCardInput,
	EntityCardResult,
} from './types.js'

/** Dependencies the cards need beyond the pure input. `project` resolves
 * crop paths to bytes; unit tests driving the kernel without a project on
 * disk omit it and get deterministic placeholder bytes instead. */
export interface EntityCardDeps {
	sourceIndex: SourceIndex
	project?: Project
	/**
	 * Vision-capable model crop-bearing character cards run on (spec
	 * 「插图人物参考」): only a model whose input modalities include images
	 * actually sees the crop payloads — pi-ai replaces image blocks with an
	 * omission placeholder otherwise, so a crop-bearing card must never be
	 * authored on the text-only main model. When absent, crop-bearing units
	 * fail as per-entity errors (visible in the synthesis result failures)
	 * instead of silently dropping the images; text-only cards always run on
	 * the caller's own context model exactly as before.
	 */
	visionModel?: Model<Api>
}

const maxKeyPassages = 6
const maxDialoguePassages = 3
const passageExcerptLimit = 1200

function selectKeyPassages(
	seed: EntitySeed,
	chapterParagraphs: readonly {
		chapterId: string
		paragraphs: readonly { id: string; text: string }[]
	}[],
): { chapterId: string; paragraphId: string; text: string }[] {
	const paragraphLookup = new Map<
		string,
		{ chapterOrder: number; paragraphOrder: number; text: string }
	>()
	for (const [chapterOrder, chapter] of chapterParagraphs.entries())
		for (const [paragraphOrder, paragraph] of chapter.paragraphs.entries())
			paragraphLookup.set(`${chapter.chapterId}\0${paragraph.id}`, {
				chapterOrder,
				paragraphOrder,
				text: paragraph.text,
			})

	const candidates: {
		chapterId: string
		paragraphId: string
		text: string
		chapterOrder: number
		paragraphOrder: number
	}[] = []
	const seen = new Set<string>()
	const pushCandidate = (chapterId: string, paragraphId: string) => {
		const key = `${chapterId}\0${paragraphId}`
		if (seen.has(key)) return
		const found = paragraphLookup.get(key)
		if (!found) return
		seen.add(key)
		candidates.push({
			chapterId,
			paragraphId,
			text: found.text,
			chapterOrder: found.chapterOrder,
			paragraphOrder: found.paragraphOrder,
		})
	}
	for (const ref of seed.evidence) pushCandidate(ref.chapterId, ref.paragraphId)

	const labels = [seed.name, ...seed.aliases]
		.map((label) => label.trim())
		.filter(Boolean)
	if (candidates.length < maxKeyPassages && labels.length) {
		for (const chapter of chapterParagraphs) {
			for (const paragraph of chapter.paragraphs) {
				if (labels.some((label) => paragraph.text.includes(label)))
					pushCandidate(chapter.chapterId, paragraph.id)
				if (candidates.length >= maxKeyPassages * 3) break
			}
			if (candidates.length >= maxKeyPassages * 3) break
		}
	}
	if (!candidates.length) return []

	const chosen: typeof candidates = []
	const picked = new Set<string>()
	const pick = (candidate: (typeof candidates)[number]) => {
		const key = `${candidate.chapterId}\0${candidate.paragraphId}`
		if (picked.has(key) || chosen.length >= maxKeyPassages) return false
		picked.add(key)
		chosen.push(candidate)
		return true
	}

	pick(candidates[0])

	if (seed.kind === 'character') {
		const isDialogue = (text: string) =>
			/[「『“"]/u.test(text) ||
			labels.some((label) => {
				const opener = text.replace(/^[\s\u3000]+/u, '').slice(0, 48)
				return opener.startsWith(`${label}：`) || opener.startsWith(`${label}:`)
			})
		let dialogueCount = chosen.filter((entry) => isDialogue(entry.text)).length
		const dialogueChapters = new Set(
			chosen.filter((entry) => isDialogue(entry.text)).map((e) => e.chapterId),
		)
		for (const pass of [0, 1]) {
			for (const candidate of candidates) {
				if (
					dialogueCount >= maxDialoguePassages ||
					chosen.length >= maxKeyPassages
				)
					break
				if (!isDialogue(candidate.text)) continue
				if (pass === 0 && dialogueChapters.has(candidate.chapterId)) continue
				if (pick(candidate)) {
					dialogueCount++
					dialogueChapters.add(candidate.chapterId)
				}
			}
		}
	}

	const coveredChapters = new Set(chosen.map((entry) => entry.chapterId))
	for (const candidate of candidates) {
		if (chosen.length >= maxKeyPassages) break
		if (coveredChapters.has(candidate.chapterId)) continue
		if (pick(candidate)) coveredChapters.add(candidate.chapterId)
	}
	for (const candidate of candidates) {
		if (chosen.length >= maxKeyPassages) break
		pick(candidate)
	}

	chosen.sort(
		(a, b) =>
			a.chapterOrder - b.chapterOrder || a.paragraphOrder - b.paragraphOrder,
	)
	return chosen.map((entry) => ({
		chapterId: entry.chapterId,
		paragraphId: entry.paragraphId,
		text: excerpt(entry.text, passageExcerptLimit),
	}))
}

/**
 * Author one reference card per entity, concurrently through the shared
 * lane pool (default 6 lanes — pass `production.textConcurrency`). The
 * caller owns the `AgentContext` (model, stream, journal database) exactly
 * like the preview and disambiguation stages, so journal reuse applies per
 * entity: a volume rerun re-authors only entities whose input changed.
 */
export async function buildEntityCards(
	input: EntityCardInput,
	deps: EntityCardDeps,
	ctx: AgentContext,
	options: {
		concurrency?: number
		onUnitOutcome?: UnitOutcomeReporter
	} = {},
): Promise<EntityCardResult> {
	const toolInput: EntityCardToolInput = {
		workId: input.workId,
		chapterIds: input.chapterIds,
		previews: input.previews,
	}
	const tools = entityCardTools(deps.sourceIndex, toolInput)
	const existingByKey = new Map(
		(input.existingEntities ?? []).map((entry) => [
			`${entry.kind}:${entry.id}`,
			entry,
		]),
	)
	const entries: (EntityCardEntry | undefined)[] = new Array(
		input.entities.length,
	)
	const failures: EntityCardFailure[] = []

	if (!input.entities.length) return { entries: [], failures: [] }

	// The verification corpus: every indexed paragraph of the volume, read
	// once per chapter and shared by all entities. Chapter paragraph ids
	// come from the caller (chapter.json), so the reads are exact ranges.
	const chapterParagraphs = input.chapterIds.map((chapterId) => {
		const ids = input.paragraphIds.find(
			(entry) => entry.chapterId === chapterId,
		)?.paragraphIds
		if (!ids?.length)
			throw new Error(
				`Chapter ${chapterId} carries no paragraph ids; pass chapter.json paragraphIds in EntityCardInput.paragraphIds`,
			)
		const rows = deps.sourceIndex.read(
			input.workId,
			chapterId,
			ids[0],
			ids[ids.length - 1],
		)
		return {
			chapterId,
			paragraphs: rows.map((row) => ({ id: row.paragraphId, text: row.text })),
		}
	})

	await runSynthesisBatch(
		input.entities,
		options.concurrency,
		ctx.signal,
		async (seed, position) => {
			ctx.signal?.throwIfAborted()
			const existing = existingByKey.get(`${seed.kind}:${seed.id}`)
			// Illustration crops (spec「插图人物参考」): characters with a crop
			// entry get their card written by the vision model over the cropped
			// references. Every character input pins both crops — the empty sha
			// when the crop does not exist — so characters without crops keep an
			// unchanging input shape and adding crops later invalidates exactly
			// their card.
			const cropPaths =
				seed.kind === 'character' ? input.crops?.[seed.id] : undefined
			const loaded = await loadCropImages(deps.project, cropPaths)
			const cropPins = {
				fullBody: {
					path: loaded?.fullBody?.path ?? '',
					sha256: loaded?.fullBody?.sha256 ?? emptyCropSha,
				},
				face: {
					path: loaded?.face?.path ?? '',
					sha256: loaded?.face?.sha256 ?? emptyCropSha,
				},
			}
			const cropPayloads: CropPayloads | undefined = loaded
				? {
						...(loaded.fullBody
							? {
									fullBody: {
										data: loaded.fullBody.data,
										mimeType: loaded.fullBody.mimeType,
									},
								}
							: {}),
						...(loaded.face
							? {
									face: {
										data: loaded.face.data,
										mimeType: loaded.face.mimeType,
									},
								}
							: {}),
					}
				: undefined
			const seedExcerpts = selectKeyPassages(seed, chapterParagraphs)
			const agentInput: CardAgentInput = {
				language: input.language,
				volumeId: input.volumeId,
				entity: {
					id: seed.id,
					kind: seed.kind,
					name: seed.name,
					aliases: seed.aliases,
					descriptions: seed.descriptions,
					evidence: seed.evidence,
					chapters: seed.chapters,
				},
				...(existing
					? {
							existing: {
								name: existing.name,
								aliases: existing.aliases ?? [],
								...(existing.description
									? { description: existing.description }
									: {}),
							},
						}
					: {}),
				roster: scopeCardRoster(seed, input.roster),
				chapterIds: [...input.chapterIds],
				seedExcerpts,
				chapterParagraphs,
				...(seed.kind === 'character' ? { crops: cropPins } : {}),
			}
			// A crop-bearing card must run on the vision model — authoring it on
			// the text-only main model would let pi-ai replace the crop images
			// with an omission placeholder and write the appearance card blind.
			// Without one the unit degrades to a typed configuration failure,
			// reported exactly like the policy-blocked and escalated outcomes: a
			// missing vision capability is not a transport or model failure, so
			// it must not feed the service-down abort accounting — the synthesis
			// result carries it as a degraded unit instead of silently dropping
			// the images, mirroring the crop pass's own degrade-not-fail
			// convention; text-only units are unaffected.
			const cropRun = cropPayloads !== undefined
			if (cropRun && !deps.visionModel) {
				options.onUnitOutcome?.('degraded')
				failures.push({
					entityId: seed.id,
					kind: seed.kind,
					status: 'configuration',
					reason:
						'crop-bearing entity card requires a vision-capable model, but no vision connection was resolved — configure a vision model for the visual slot',
				})
				return
			}
			let result: RunResult<EntityCardSubmission>
			try {
				result = await runAgent(
					{
						...cardSpec(cropPayloads),
						tools,
						scope: {
							workId: input.workId,
							stage: 'synthesis',
							key: `synthesis-entity-card:${input.volumeId}:${seed.id}`,
						},
					},
					agentInput,
					// The input hash pins the run's model identity, so routing the
					// crop-bearing run onto the vision model both lets it see the
					// images and re-authors the card whenever the vision model
					// changes; usage rows key off the model object, so the shared
					// stream wrapper needs no retargeting.
					cropRun && deps.visionModel
						? { ...ctx, model: deps.visionModel }
						: ctx,
				)
			} catch (error) {
				// Fatal conditions (cancellation, budget refusal) propagate out of
				// the batch; every other run failure becomes a typed per-entity
				// failure in the synthesis result (partial synthesis, spec §4.2).
				if (isFatalRunError(error, ctx.signal)) throw error
				options.onUnitOutcome?.('error', error)
				failures.push({
					entityId: seed.id,
					kind: seed.kind,
					status: 'error',
					reason: error instanceof Error ? error.message : String(error),
				})
				return
			}
			if (result.status === 'policy_blocked') {
				options.onUnitOutcome?.('degraded')
				failures.push({
					entityId: seed.id,
					kind: seed.kind,
					status: 'policy_blocked',
					reason: `content policy blocked the card run (stage ${result.at.stage})`,
					runId: result.runId,
				})
				return
			}
			if (result.status === 'escalated') {
				options.onUnitOutcome?.('degraded')
				failures.push({
					entityId: seed.id,
					kind: seed.kind,
					status: 'escalated',
					reason: result.reason,
					runId: result.runId,
				})
				return
			}
			options.onUnitOutcome?.('ok')
			entries[position] = {
				entityId: seed.id,
				kind: seed.kind,
				patch: cardPatch(seed, result.value, existing, cropRun),
				runId: result.runId,
				partial: result.status === 'partial',
				unresolved:
					result.status === 'partial'
						? result.unresolved.map((issue) => ({
								pointer: issue.pointer,
								reason: issue.reason,
							}))
						: [],
			}
		},
	)

	return {
		entries: entries.filter(
			(entry): entry is EntityCardEntry => entry !== undefined,
		),
		failures,
	}
}
