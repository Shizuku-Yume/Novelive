import type { AgentTool } from '@earendil-works/pi-agent-core'
import { arr, bool, obj, type Static, str } from '@earendil-works/pi-schema'
import { defaultWorkSettings, type WorkSettings } from '@novelive/format/model'
import {
	type CompileOptions,
	compileScript,
	formatScene,
} from '@novelive/format/script'
import { type AgentSpec, type RunResult, runAgent } from '../../agent/index.js'
import { loadPrompt } from '../../agent/prompts.js'
import { type ProposedMark, validateProposedMark } from './marks.js'
import {
	adaptationExamples,
	applyReplacements,
	cleanNvsOutput,
	formatDiagnostics,
	nvsReference,
} from './nvs.js'
import { adaptationRuleFor, chapterPackText, densityRuleFor } from './plan.js'
import type {
	SceneWriteOutcome,
	WriteChapterInput,
	WriteOptions,
	WriteSceneInput,
} from './types.js'
import { writerAgentContext } from './writer-context.js'

/**
 * `scene.write` (spec §4.3): a multi-turn kernel run writing exactly one
 * scene. Tools: `check_nvs` compiles the current draft and returns the
 * compiler diagnostics inside the same conversation; `lookup_bible` and
 * `read_source` answer setting and out-of-range source questions. The finish
 * tool is `submit_scene`; verify compiles the submitted NVS and rejects a
 * non-compiling submission with the diagnostics as the reason — so compile
 * feedback always comes back inside the same conversation. Six provider
 * turns; at the cap the scene is a partial result flagged 需要处理, never a
 * chapter abort.
 *
 * Compilation during writing is scene-local: `paragraphIds` is the scene's
 * own range, so `E_SOURCE_COVERAGE` means "this scene does not cover its own
 * assignment exactly once" — never a complaint about the rest of the chapter.
 */

const proposedMarkSchema = obj({
	name: str({ minLength: 1, maxLength: 64 }),
	css: str({ minLength: 1, maxLength: 1024 }),
	perChar: bool(),
})
export const sceneWriteOutputSchema = obj({
	nvs: str({ minLength: 1 }),
	proposedMarks: arr(proposedMarkSchema),
})
export type SceneWriteOutput = Static<typeof sceneWriteOutputSchema>

export type SceneInput = {
	language: string
	adaptation: string
	density: string
	chapterId: string
	sceneIndex: number
	title: string
	from: string
	to: string
	cast: readonly string[]
	location?: string
	beats: readonly string[]
	targetLines: number
	chapterPack: string
	previousEnding?: string
	rewrite?: { instruction?: string; currentNvs: string }
	assignedSource: string
	registeredMarks: readonly string[]
	assetIds: readonly string[]
	preset: {
		style: string
		constraints: string
		temperature?: number
		topP?: number
		maxTokens?: number
		replacements: readonly { find: string; replace: string }[]
	}
}

/** Paragraphs of one inclusive range of the chapter, empty when the range is invalid. */
export function sceneParagraphs(
	paragraphs: readonly { id: string; text: string }[],
	from: string,
	to: string,
): readonly { id: string; text: string }[] {
	const start = paragraphs.findIndex(({ id }) => id === from)
	const end = paragraphs.findIndex(({ id }) => id === to)
	if (start === -1 || end === -1 || start > end) return []
	return paragraphs.slice(start, end + 1)
}

function formatSource(
	paragraphs: readonly { id: string; text: string }[],
): string {
	return paragraphs.map(({ id, text }) => `${id}: ${text}`).join('\n')
}

const scenePrompt = loadPrompt('writing.scene-write')

function sceneSystem(
	input: SceneInput,
	settings: WorkSettings,
	preset: WriteChapterInput['preset'],
): { title: string; body: string }[] {
	const sections = [
		{
			title: 'role',
			body: scenePrompt.render({
				language: input.language,
				adaptation: input.adaptation,
				density: input.density,
			}),
		},
		{
			title: 'nvs-format',
			body: [
				nvsReference,
				adaptationExamples[settings.adaptation],
				// The other two densities follow as contrast, so the writer
				// recognizes the target density by difference, not by rule text alone.
				...(['faithful', 'balanced', 'condensed'] as const)
					.filter((key) => key !== settings.adaptation)
					.map((key) => adaptationExamples[key]),
			].join('\n\n'),
		},
	]
	const blocks: string[] = []
	if (preset.style) blocks.push(`Writer style preset:\n${preset.style}`)
	if (preset.constraints)
		blocks.push(`Writer constraints (mandatory):\n${preset.constraints}`)
	if (blocks.length)
		sections.push({ title: 'writer-preset', body: blocks.join('\n\n') })
	return sections
}

function lookupBibleTool(input: WriteChapterInput): AgentTool<object, unknown> {
	const pack = input.contextPack
	return {
		name: 'lookup_bible',
		label: 'lookup_bible',
		description:
			'Look up a bible entry — a character, location, glossary term or relation — by exact id or by a name fragment. Use it for setting details the context pack does not spell out. Do not use it for source text; use read_source for that.',
		parameters: obj({
			kind: str({ description: 'character | location | term | relation' }),
			query: str({ description: 'Exact id, or a name/alias fragment.' }),
		}) as object,
		execute: async (_id, params) => {
			const { kind, query } = params as { kind: string; query: string }
			const needle = query.trim().toLowerCase()
			const matches = <T extends { characterId?: string; id?: string }>(
				entries: readonly T[],
				names: (entry: T) => (string | undefined)[],
			) =>
				entries.filter(
					(entry) =>
						entry.id === query ||
						entry.characterId === query ||
						names(entry).some((entryName) =>
							entryName?.toLowerCase().includes(needle),
						),
				)
			let result: unknown
			let empty = false
			switch (kind) {
				case 'character': {
					const voice = matches(pack.characters.voice, (entry) => [entry.name])
					const visual = matches(pack.characters.visual, (entry) => [
						entry.name,
					])
					empty = voice.length === 0 && visual.length === 0
					result = {
						voice: voice.slice(0, 4),
						visual: visual.slice(0, 4),
						...(voice.length > 4 || visual.length > 4
							? { note: 'more entries match; narrow the query' }
							: {}),
					}
					break
				}
				case 'location': {
					const found = matches(pack.locations, (entry) => [
						entry.name,
						entry.originalName,
					]).slice(0, 4)
					empty = found.length === 0
					result = found
					break
				}
				case 'term': {
					const found = pack.terms
						.filter(
							(entry) =>
								entry.original.toLowerCase().includes(needle) ||
								entry.written.toLowerCase().includes(needle),
						)
						.slice(0, 8)
					empty = found.length === 0
					result = found
					break
				}
				case 'relation': {
					const found = pack.relations
						.filter((entry) => entry.from === query || entry.to === query)
						.slice(0, 8)
					empty = found.length === 0
					result = found
					break
				}
				default:
					return {
						content: [
							{
								type: 'text',
								text: `Unknown kind "${kind}"; use character, location, term or relation.`,
							},
						],
						details: {},
						isError: true,
					}
			}
			return {
				content: [
					{
						type: 'text',
						text: empty
							? `No ${kind} entries match "${query}". The context pack in the first message carries what this chapter uses; anything else is out of scope for this scene.`
							: JSON.stringify(result),
					},
				],
				details: {},
			}
		},
	}
}

function readSourceTool(input: WriteChapterInput): AgentTool<object, unknown> {
	return {
		name: 'read_source',
		label: 'read_source',
		description:
			'Read source paragraphs of this chapter by inclusive paragraph id range, including text OUTSIDE the assigned scene range. Use it for context — what happened just before, what a beat foreshadows. Never adapt text outside the assigned range into this scene.',
		parameters: obj({
			from: str({ description: 'First paragraph id, e.g. p0001' }),
			to: str({ description: 'Last paragraph id, inclusive' }),
		}) as object,
		execute: async (_id, params) => {
			const { from, to } = params as { from: string; to: string }
			const rows = sceneParagraphs(input.paragraphs, from, to)
			if (!rows.length) {
				return {
					content: [
						{
							type: 'text',
							text: `Range ${from}-${to} is not a valid ordered range of this chapter. Valid paragraph ids run ${input.paragraphs[0]?.id} … ${input.paragraphs.at(-1)?.id}.`,
						},
					],
					details: {},
					isError: true,
				}
			}
			// Page long ranges: a courteous cursor keeps the model from re-reading
			// hundreds of paragraphs blindly; the kernel stubs oversized results
			// either way and the call stays re-callable.
			const max = 24
			const page = rows.slice(0, max)
			return {
				content: [
					{
						type: 'text',
						text:
							formatSource(page) +
							(rows.length > max
								? `\n[${rows.length - max} more paragraphs in this range; request a narrower range to read them]`
								: ''),
					},
				],
				details: {},
			}
		},
	}
}

function checkNvsTool(
	input: WriteSceneInput,
	compileOptions: CompileOptions,
): AgentTool<object, unknown> {
	return {
		name: 'check_nvs',
		label: 'check_nvs',
		description:
			'Compile the current scene draft exactly as the pipeline compiler will: writer-preset replacement rules are applied first, then the NVS compiler runs. Returns OK or the full diagnostics with line numbers, messages and fix hints. Call this before submitting; a non-compiling submission is rejected with the same diagnostics.',
		parameters: obj({
			nvs: str({ description: 'The complete scene NVS draft.' }),
		}) as object,
		execute: async (_id, params) => {
			const { nvs } = params as { nvs: string }
			const replaced = applyReplacements(
				cleanNvsOutput(nvs),
				input.preset.replacements,
			)
			const compiled = compileScript(replaced, compileOptions)
			const diagnostics = compiled.diagnostics
			const errors = diagnostics.filter(({ code }) => code.startsWith('E_'))
			if (compiled.ok && diagnostics.length === 0)
				return {
					content: [
						{
							type: 'text',
							text: 'OK — the draft compiles with no errors and no warnings.',
						},
					],
					details: {},
				}
			return {
				content: [
					{
						type: 'text',
						text:
							errors.length === 0
								? `Compiles. Warnings:\n${formatDiagnostics(diagnostics)}`
								: `Does not compile. Diagnostics:\n${formatDiagnostics(diagnostics)}`,
					},
				],
				details: {},
				isError: errors.length > 0,
			}
		},
	}
}

function verifyScene(
	output: SceneWriteOutput,
	input: SceneInput,
	compileOptions: CompileOptions,
	replacements: WriteChapterInput['preset']['replacements'],
): {
	accepted: SceneWriteOutput
	rejected: { item: unknown; pointer: string; reason: string }[]
} {
	const rejected: { item: unknown; pointer: string; reason: string }[] = []
	const marks: ProposedMark[] = []
	for (const [index, mark] of output.proposedMarks.entries()) {
		const problem = validateProposedMark(mark, input.registeredMarks)
		if (problem)
			rejected.push({
				item: mark,
				pointer: `/proposedMarks/${index}`,
				reason: problem,
			})
		else marks.push({ name: mark.name, css: mark.css, perChar: mark.perChar })
	}
	// Replacements before compile (spec §4.3): the text stored and returned is
	// the replacement-applied one, so downstream stages never re-apply rules.
	const nvs = applyReplacements(cleanNvsOutput(output.nvs), replacements)
	const compiled = compileScript(nvs, compileOptions)
	const errors = compiled.diagnostics.filter(({ code }) =>
		code.startsWith('E_'),
	)
	const sceneCount = (nvs.match(/^\s*scene(?:\s|$)/gm) ?? []).length
	if (sceneCount !== 1)
		rejected.push({
			item: null,
			pointer: '/nvs',
			reason:
				sceneCount === 0
					? 'the NVS contains no scene header; submit exactly one complete scene starting with `scene <title>`'
					: `the NVS contains ${sceneCount} scenes; submit exactly one scene — this run writes only the assigned one`,
		})
	else if (!compiled.ok)
		rejected.push({
			item: null,
			pointer: '/nvs',
			reason: `the scene does not compile; fix these diagnostics and resubmit (check_nvs shows the same list):\n${formatDiagnostics(errors)}`,
		})
	return {
		accepted: {
			nvs,
			proposedMarks: marks as SceneWriteOutput['proposedMarks'],
		},
		rejected,
	}
}

/**
 * Write one scene. The outcome always carries the best-effort NVS; a run
 * that converges stores the compile-clean, id-assigned, `formatScene`-shaped
 * text. `needsAttention` marks partial and non-compiling results (需要处理),
 * `policyBlocked` marks moderation refusals for the desensitization path.
 */
export async function writeScene(
	input: WriteSceneInput,
	options: WriteOptions,
	scopeKey: string,
): Promise<SceneWriteOutcome> {
	const settings = input.settings ?? defaultWorkSettings()
	const ctx = writerAgentContext(input, options)
	const paragraphs = sceneParagraphs(
		input.paragraphs,
		input.scene.from,
		input.scene.to,
	)
	if (!paragraphs.length)
		throw new Error(
			`Scene range ${input.scene.from}-${input.scene.to} is not part of chapter ${input.chapterId}`,
		)
	// Scene-local compilation: coverage must hold inside the scene's own range.
	const compileOptions: CompileOptions = {
		...options.script,
		paragraphIds: paragraphs.map(({ id }) => id),
		sceneIds: undefined,
	}
	const sceneInput: SceneInput = {
		language: input.language,
		adaptation: adaptationRuleFor(settings),
		density: densityRuleFor(settings),
		chapterId: input.chapterId,
		sceneIndex: input.scene.index,
		title: input.scene.title,
		from: input.scene.from,
		to: input.scene.to,
		cast: input.scene.cast,
		...(input.scene.location ? { location: input.scene.location } : {}),
		beats: input.scene.beats,
		targetLines: input.scene.targetLines,
		chapterPack: chapterPackText(input, settings),
		...(input.previousEnding ? { previousEnding: input.previousEnding } : {}),
		...(input.rewrite ? { rewrite: input.rewrite } : {}),
		assignedSource: formatSource(paragraphs),
		registeredMarks: [...(options.script.customMarks ?? [])],
		assetIds: options.script.assets.map(({ id }) => id),
		preset: {
			style: input.preset.style,
			constraints: input.preset.constraints,
			...(input.preset.temperature !== undefined
				? { temperature: input.preset.temperature }
				: {}),
			...(input.preset.topP !== undefined ? { topP: input.preset.topP } : {}),
			...(input.preset.maxTokens !== undefined
				? { maxTokens: input.preset.maxTokens }
				: {}),
			replacements: input.preset.replacements.map(({ find, replace }) => ({
				find,
				replace,
			})),
		},
	}
	const spec: AgentSpec<SceneInput, SceneWriteOutput> = {
		prompt: scenePrompt.ref,
		role: 'writing',
		finishTool: {
			name: 'submit_scene',
			description:
				'Submit the finished scene: the complete NVS text plus optional new text-effect mark proposals. The NVS must compile — check it with check_nvs first; a non-compiling submission is rejected with the compiler diagnostics.',
		},
		system: (current) => sceneSystem(current, settings, input.preset),
		context: (current) => [
			{ type: 'text', text: current.chapterPack },
			{
				type: 'text',
				text: [
					`Scene assignment:`,
					`- title: ${current.title}`,
					`- source range: ${current.from}-${current.to}`,
					`- cast (bible character ids): ${current.cast.join(', ') || '(narration only)'}`,
					...(current.location ? [`- location: ${current.location}`] : []),
					`- beats: ${current.beats.join(' → ')}`,
					`- target lines: about ${current.targetLines}`,
					...(current.rewrite
						? [
								'',
								'This is a rewrite of an existing scene. The current scene text:',
								current.rewrite.currentNvs,
								...(current.rewrite.instruction
									? [
											`Creator rewrite instruction: ${current.rewrite.instruction}`,
										]
									: []),
							]
						: []),
					...(current.previousEnding
						? [
								'',
								`The previous scene ends with this line (continuity only; do not repeat it): ${current.previousEnding}`,
							]
						: []),
				].join('\n'),
			},
			{
				type: 'text',
				text: `Source paragraphs of this scene:\n${current.assignedSource}`,
			},
			{
				type: 'text',
				text: current.registeredMarks.length
					? `Registered custom marks you may use in NVS: ${current.registeredMarks.join(', ')}.`
					: 'There are no registered custom marks.',
			},
			{
				type: 'text',
				text: current.assetIds.length
					? `Registered asset ids (the only ones stage commands may reference):\n${current.assetIds.join('\n')}`
					: 'No assets are registered yet; write no stage commands that reference assets.',
			},
		],
		task: (current) =>
			`Write the scene as NVS covering ${current.from}-${current.to} exactly once, check it with check_nvs until it compiles, then submit it through the submit_scene tool.`,
		tools: [
			checkNvsTool(input, compileOptions),
			lookupBibleTool(input),
			readSourceTool(input),
		],
		output: sceneWriteOutputSchema,
		verify: (output, current) =>
			verifyScene(output, current, compileOptions, input.preset.replacements),
		budget: {
			turns: 6,
			softAt: 4,
			...(input.preset.maxTokens !== undefined
				? { outputTokens: input.preset.maxTokens }
				: {}),
		},
		onExhausted: 'finalize',
		scope: {
			workId: input.workId,
			stage: 'write',
			chapterId: input.chapterId,
			key: scopeKey,
		},
	}
	const result = await runAgent(spec, sceneInput, ctx)
	return outcomeOf(result, input, compileOptions)
}

function outcomeOf(
	result: RunResult<SceneWriteOutput>,
	input: WriteSceneInput,
	compileOptions: CompileOptions,
): SceneWriteOutcome {
	const base = {
		index: input.scene.index,
		title: input.scene.title,
		proposedMarks: [] as ProposedMark[],
		unresolved: [] as { pointer: string; reason: string }[],
		runId: result.runId,
	}
	if (result.status === 'policy_blocked')
		return {
			...base,
			nvs: input.rewrite?.currentNvs ?? '',
			needsAttention: true,
			policyBlocked: true,
		}
	if (result.status === 'escalated')
		return {
			...base,
			nvs: input.rewrite?.currentNvs ?? '',
			needsAttention: true,
			policyBlocked: false,
		}
	const nvs = result.value.nvs
	const compiled = compileScript(nvs, compileOptions)
	// Format from the compiled scene so the stored NVS carries the assigned
	// scene/line ids in the canonical shape. A non-compiling best-effort draft
	// is stored as submitted — already replacement-applied inside verify.
	let formatted = nvs
	if (compiled.ok) {
		const [first] = compiled.scenes
		if (first) formatted = formatScene(first.scene).trimEnd()
	}
	return {
		...base,
		nvs: formatted,
		needsAttention: result.status === 'partial' || !compiled.ok,
		policyBlocked: false,
		proposedMarks: result.value.proposedMarks.map((mark) => ({
			name: mark.name,
			css: mark.css,
			perChar: mark.perChar,
		})),
		unresolved:
			result.status === 'partial'
				? result.unresolved.map(({ pointer, reason }) => ({ pointer, reason }))
				: [],
		...(compiled.ok ? {} : { diagnostics: compiled.diagnostics }),
		runId: result.runId,
	}
}
