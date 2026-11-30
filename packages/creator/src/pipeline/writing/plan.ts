import { arr, int, obj, opt, type Static, str } from '@earendil-works/pi-schema'
import { defaultWorkSettings, type WorkSettings } from '@novelive/format/model'
import {
	type AgentSpec,
	type RejectedItem,
	runStructured,
} from '../../agent/index.js'
import { loadPrompt } from '../../agent/prompts.js'
import type {
	ChapterPlan,
	PlanFailure,
	PlanScene,
	WriteChapterInput,
	WriteOptions,
} from './types.js'
import { writerAgentContext } from './writer-context.js'

/**
 * `chapter.plan` (spec §4.3): one structured kernel run that splits the
 * chapter into ordered scenes. verify enforces the hard invariants — every
 * paragraph covered exactly once and in order, cast limited to known bible
 * character ids, plausible `targetLines` — before accepting the whole plan.
 */

const planSceneSchema = obj({
	title: str({ minLength: 1 }),
	from: str({ pattern: '^p(?!0+$)[0-9]{4,}$' }),
	to: str({ pattern: '^p(?!0+$)[0-9]{4,}$' }),
	cast: arr(str()),
	location: opt(str()),
	beats: arr(str({ minLength: 1 }), { minItems: 1 }),
	targetLines: int({ minimum: 1, maximum: 400 }),
})
export const chapterPlanOutputSchema = obj({
	scenes: arr(planSceneSchema, { minItems: 1 }),
})
export type ChapterPlanOutput = Static<typeof chapterPlanOutputSchema>

export type PlanInput = {
	language: string
	chapterId: string
	paragraphs: readonly { id: string; text: string }[]
	/** Bible character ids the plan may cast. */
	characterIds: readonly string[]
	/** Serialized context pack + ledger + rules block for the first user message. */
	chapterPack: string
	adaptation: string
	density: string
	preset: {
		temperature?: number
		topP?: number
	}
}

const planPrompt = loadPrompt('writing.chapter-plan')

const adaptationRule = {
	faithful:
		'Faithful adaptation: preserve sentence order; split sentences without removing facts — about one line per source sentence.',
	balanced:
		'Balanced adaptation: 1–3 lines per source paragraph, 30–70 characters per line.',
	condensed:
		'Condensed adaptation: 0–2 short narration lines per source paragraph, around 15–45 characters each; still account for every source paragraph.',
} as const

const densityRule = {
	loose: 'loose — most staging is left to the art director',
	standard:
		'standard — visual beats where location, mood or action materially changes',
	aggressive: 'aggressive — frequent performance beats at actionable moments',
} as const

export function adaptationRuleFor(settings: WorkSettings): string {
	return adaptationRule[settings.adaptation]
}

export function densityRuleFor(settings: WorkSettings): string {
	return densityRule[settings.stagingDensity]
}

function planIssues(
	output: ChapterPlanOutput,
	input: PlanInput,
): RejectedItem[] {
	const positions = new Map(
		input.paragraphs.map(({ id }, index) => [id, index]),
	)
	const knownCast = new Set(input.characterIds)
	const rejected: RejectedItem[] = []
	let expected = 0
	output.scenes.forEach((scene, index) => {
		const from = positions.get(scene.from)
		const to = positions.get(scene.to)
		const pointer = `/scenes/${index}`
		if (from === undefined || to === undefined || from > to) {
			rejected.push({
				item: scene,
				pointer,
				reason: `source range ${scene.from}-${scene.to} is not a valid ordered paragraph range of this chapter`,
			})
			return
		}
		if (from !== expected) {
			rejected.push({
				item: scene,
				pointer,
				reason:
					from < expected
						? `overlaps the previous scene: it must start at ${input.paragraphs[expected]?.id ?? 'the end of the chapter'}`
						: `leaves a gap: this scene must start at ${input.paragraphs[expected]?.id}`,
			})
			return
		}
		expected = to + 1
		const unknownCast = scene.cast.filter((id) => !knownCast.has(id))
		if (unknownCast.length) {
			rejected.push({
				item: scene,
				pointer,
				reason: `cast contains ids that are not bible characters: ${unknownCast.join(', ')}`,
			})
			return
		}
		const span = to - from + 1
		const linesUpper = Math.max(8, span * 12)
		if (scene.targetLines > linesUpper) {
			rejected.push({
				item: scene,
				pointer,
				reason: `targetLines ${scene.targetLines} is implausible for ${span} source paragraph(s); scale it to the adaptation density`,
			})
		}
	})
	if (rejected.length === 0 && expected !== input.paragraphs.length) {
		rejected.push({
			item: output.scenes.at(-1),
			pointer: '/scenes',
			reason: `the last scene must end at ${input.paragraphs.at(-1)?.id} so every paragraph is covered exactly once`,
		})
	}
	return rejected
}

const planSpec: Omit<AgentSpec<PlanInput, ChapterPlanOutput>, 'scope'> = {
	prompt: planPrompt.ref,
	role: 'writing',
	cache: 'long',
	finishTool: {
		name: 'submit_plan',
		description:
			'Submit the scene plan for the chapter. Scenes must cover every source paragraph exactly once and in order.',
	},
	system: (input) => [
		{ title: 'role', body: planPrompt.render({ language: input.language }) },
		{
			title: 'density',
			body: `Adaptation: ${input.adaptation}\nPerformance density: ${input.density}`,
		},
	],
	context: (input) => [
		{ type: 'text', text: input.chapterPack },
		{
			type: 'text',
			text: `Chapter ${input.chapterId} source paragraphs:\n${input.paragraphs.map(({ id, text }) => `${id}: ${text}`).join('\n')}`,
		},
	],
	task: (input) =>
		`Plan the scenes of chapter ${input.chapterId} and submit the plan through the submit_plan tool.`,
	tools: [],
	output: chapterPlanOutputSchema,
	verifierVersion: '1',
	verify: (output, input) => ({
		accepted: output,
		rejected: planIssues(output, input),
	}),
	submissionMode: 'atomic',
	budget: { turns: 2, softAt: 1 },
	onExhausted: 'escalate',
}

/**
 * Serialize the context pack, ledger and rules into the first-user-message
 * chapter pack. Shared by `chapter.plan` and `scene.write` so both read the
 * same cache-stable prefix.
 */
export function chapterPackText(
	input: WriteChapterInput,
	settings: WorkSettings,
): string {
	const pack = {
		characters: input.contextPack.characters,
		relations: input.contextPack.relations,
		terms: input.contextPack.terms,
		locations: input.contextPack.locations.map((location) => ({
			id: location.id,
			name: location.name,
			...(location.originalName ? { originalName: location.originalName } : {}),
			description: location.description,
			...(location.variants ? { variants: location.variants } : {}),
		})),
	}
	// Canonical names ride the pack as a fixed orthography brief (the legacy
	// writer contract): source spellings → target spellings, plus every
	// glossary term in force for this chapter. Cross-language adaptations
	// depend on it — a voice card's `name` alone never carries the original.
	const canonical = [
		...input.contextPack.characters.voice
			.filter(({ originalName }) => originalName)
			.map(
				({ characterId, name, originalName }) =>
					`${originalName} → ${name} (ID: ${characterId})`,
			),
		...input.contextPack.locations
			.filter(
				(location) =>
					location.originalName && location.originalName !== location.name,
			)
			.map(
				(location) =>
					`${location.originalName} → ${location.name} (ID: ${location.id})`,
			),
		...input.contextPack.terms.map(
			({ original, written }) => `${original} → ${written}`,
		),
	]
	const rules = [
		...(input.redLines?.length
			? [`RED LINES (mandatory, override everything else):`, ...input.redLines]
			: []),
		...(settings.requirements
			? [`Requirements: ${settings.requirements}`]
			: []),
		...(input.contextPack.rules.chapter.length
			? [
					`Chapter rules (take precedence over conflicting work rules): ${input.contextPack.rules.chapter.join('; ')}`,
				]
			: []),
		...(input.contextPack.rules.work.length
			? [`Work rules: ${input.contextPack.rules.work.join('; ')}`]
			: []),
	]
	return [
		`Chapter pack (context; JSON):\n${JSON.stringify(pack)}`,
		...(input.ledger
			? [
					`Continuity ledger after the previous chapter (JSON):\n${JSON.stringify(input.ledger)}`,
				]
			: ['This is the first chapter; there is no continuity ledger yet.']),
		...(rules.length ? [`Work and chapter rules:\n${rules.join('\n')}`] : []),
		...(canonical.length
			? [
					`Write directly in target language ${input.language}; do not translate in a separate pass. Canonical names (use these spellings consistently):\n${canonical.join('\n')}`,
				]
			: []),
	].join('\n\n')
}

/**
 * Run `chapter.plan` (spec §4.3). Every outcome is visible in the result:
 * a verified model plan (`failure` absent), or the reason no verified plan
 * exists — `policy_blocked` for the moderation rewrite path, `escalated`
 * with the kernel reason (a reused journal result that fails the current
 * verification degrades the same way). Degraded never means fabricated:
 * when there is no model plan `scenes` is empty, and the caller plans per
 * scene directly from the source paragraphs, flagging the chapter 需要处理.
 * `needsAttention` is true exactly when `failure` is present.
 */
export async function planChapter(
	input: WriteChapterInput,
	options: WriteOptions,
): Promise<ChapterPlan & { failure?: PlanFailure }> {
	if (!input.paragraphs.length)
		throw new Error('Writing requires at least one source paragraph')
	const settings = input.settings ?? defaultWorkSettings()
	const ctx = writerAgentContext(input, options)
	const packText = chapterPackText(input, settings)
	const planInput: PlanInput = {
		language: input.language,
		chapterId: input.chapterId,
		paragraphs: input.paragraphs,
		characterIds: input.contextPack.characters.voice.map(
			({ characterId }) => characterId,
		),
		chapterPack: packText,
		adaptation: adaptationRuleFor(settings),
		density: densityRuleFor(settings),
		preset: {
			...(input.preset.temperature !== undefined
				? { temperature: input.preset.temperature }
				: {}),
			...(input.preset.topP !== undefined ? { topP: input.preset.topP } : {}),
		},
	}
	const result = await runStructured(
		{
			...planSpec,
			scope: {
				workId: input.workId,
				stage: 'write',
				chapterId: input.chapterId,
				key: `write:${input.chapterId}:plan`,
			},
		},
		planInput,
		ctx,
	)
	const degraded = (
		failure: PlanFailure,
	): ChapterPlan & { failure: PlanFailure } => ({
		scenes: [],
		needsAttention: true,
		failure,
	})
	if (result.status === 'policy_blocked')
		return degraded({ kind: 'policy_blocked' })
	// `onExhausted: 'escalate'` rules out partial here; the re-check covers
	// journal results written before the current verify existed.
	if (result.status !== 'ok' || planIssues(result.value, planInput).length > 0)
		return degraded({
			kind: 'escalated',
			reason:
				result.status === 'escalated'
					? result.reason
					: 'reused plan fails current verification',
		})
	const scenes: PlanScene[] = result.value.scenes.map((scene, index) => ({
		index,
		title: scene.title,
		from: scene.from,
		to: scene.to,
		cast: [...scene.cast],
		...(scene.location ? { location: scene.location } : {}),
		beats: [...scene.beats],
		targetLines: scene.targetLines,
	}))
	return { scenes, needsAttention: false }
}
