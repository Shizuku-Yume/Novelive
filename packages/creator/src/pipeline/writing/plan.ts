import { arr, int, obj, opt, type Static, str } from '@earendil-works/pi-schema'
import { defaultWorkSettings, type WorkSettings } from '@novelive/format/model'
import { type AgentSpec, runStructured } from '../../agent/index.js'
import { loadPrompt } from '../../agent/prompts.js'
import type {
	ChapterPlan,
	PlanScene,
	WriteChapterInput,
	WriteOptions,
} from './types.js'
import { writerAgentContext } from './writer-context.js'

/**
 * `chapter.plan` (spec §4.3): one structured kernel run that splits the
 * chapter into ordered scenes. verify enforces the hard invariants — every
 * paragraph covered exactly once and in order, cast limited to known bible
 * character ids, plausible `targetLines` — item by item: broken scenes are
 * rejected back into the conversation, never silently repaired.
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

function verifyPlan(
	output: ChapterPlanOutput,
	input: PlanInput,
): {
	accepted: ChapterPlanOutput
	rejected: { item: unknown; pointer: string; reason: string }[]
} {
	const positions = new Map(
		input.paragraphs.map(({ id }, index) => [id, index]),
	)
	const knownCast = new Set(input.characterIds)
	const rejected: { item: unknown; pointer: string; reason: string }[] = []
	const scenes: ChapterPlanOutput['scenes'] = []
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
						: `leaves a gap: the previous scene ended at ${input.paragraphs[expected - 1]?.id}, so this scene must start at ${input.paragraphs[expected]?.id}`,
			})
			return
		}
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
			return
		}
		scenes.push(scene)
		expected = to + 1
	})
	const coveredAll = expected === input.paragraphs.length
	if (!coveredAll && scenes.length === output.scenes.length && scenes.length) {
		rejected.push({
			item: output.scenes.at(-1),
			pointer: `/scenes/${output.scenes.length - 1}`,
			reason: `the plan stops at ${input.paragraphs[expected - 1]?.id}; the last scene must end at ${input.paragraphs.at(-1)?.id} so every paragraph is covered exactly once`,
		})
	}
	return { accepted: { scenes }, rejected }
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
	verify: verifyPlan,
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

function fallbackPlan(input: WriteChapterInput): ChapterPlan {
	return {
		scenes: [
			{
				index: 0,
				title: input.chapterId,
				from: input.paragraphs[0].id,
				to: input.paragraphs.at(-1)?.id ?? input.paragraphs[0].id,
				cast: input.contextPack.characters.voice.map(
					({ characterId }) => characterId,
				),
				beats: ['adapt the whole chapter'],
				targetLines: Math.max(8, input.paragraphs.length * 2),
			},
		],
		needsAttention: true,
	}
}

/**
 * Run `chapter.plan`. An escalated or policy-blocked run never throws: the
 * whole chapter degrades to a single-scene fallback plan flagged for
 * attention, because some adaptation is always more useful than no chapter.
 * `policyBlocked` is reported through the result so the caller can rewrite
 * with red lines instead of accepting the fallback.
 */
export async function planChapter(
	input: WriteChapterInput,
	options: WriteOptions,
): Promise<ChapterPlan & { policyBlocked: boolean }> {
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
	if (result.status === 'policy_blocked')
		return { ...fallbackPlan(input), policyBlocked: true }
	if (result.status === 'escalated')
		return { ...fallbackPlan(input), policyBlocked: false }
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
	const complete =
		scenes.length > 0 &&
		scenes[0].from === input.paragraphs[0].id &&
		scenes.at(-1)?.to === input.paragraphs.at(-1)?.id
	return {
		scenes: complete ? scenes : fallbackPlan(input).scenes,
		needsAttention: result.status === 'partial' || !complete,
		policyBlocked: false,
	}
}
