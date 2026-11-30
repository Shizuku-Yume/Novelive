import type { DatabaseSync } from 'node:sqlite'
import type { AgentTool } from '@earendil-works/pi-agent-core'
import { arr, obj, oneOf, opt, str } from '@earendil-works/pi-schema'
import { defaultWorkSettings, type WorkSettings } from '@novelive/format/model'
import {
	type CompiledScene,
	type CompileOptions,
	compileScript,
	formatScene,
} from '@novelive/format/script'
import {
	type AgentContext,
	type AgentEvent,
	type AgentSpec,
	pool,
	type RunExecution,
	runAgent,
	runStructured,
	type Verdict,
} from '../../agent/index.js'
import { loadPrompt } from '../../agent/prompts.js'
import {
	buildTextModel,
	createTextStream,
	type TextConnection,
} from '../../models/text'
import { usagePhase } from '../../usage/index.js'
import { applyReplacements, formatDiagnostics } from './nvs.js'
import { matchQuote } from './quotes.js'
import type { WriterPresetConfig } from './types.js'

export type SourceParagraph = { id: string; text: string }

// ---------------------------------------------------------------------------
// Public contract (spec §4.4) — consumed by production wiring (slice C).
// ---------------------------------------------------------------------------

export type ReviewSeverity = 'blocker' | 'major' | 'minor'
export type ReviewCategory =
	| 'omission'
	| 'invention'
	| 'dialogue'
	| 'speaker'
	| 'inner'
	| 'sequence'
	| 'bible'
	| 'style'

export interface ReviewIssue {
	/** Stable id inside one review outcome: `rv01`, `rv02`, … */
	id: string
	category: ReviewCategory
	severity: ReviewSeverity
	sourceRef: { paragraphId: string; quote: string }
	/** `#xxxx` ids (without the `#`) of the draft lines the issue targets. */
	scriptRef: { lineIds: string[] }
	problem: string
	suggestedFix?: string
	/** Compiled scene id the issue was reported against. */
	sceneId?: string
}

export interface ReviewOutcome {
	/**
	 * The chapter scenes after revision: edits applied, recompiled with stable
	 * line ids, ready for `formatScript`. When the revised chapter does not
	 * compile as a whole the original scenes are returned instead — a revision
	 * never makes the chapter worse — and the fact surfaces in
	 * `needsAttention`.
	 */
	scenes: CompiledScene[]
	/** Every verified issue ever accepted (including minors and fixed ones). */
	issues: ReviewIssue[]
	/** Blocker/major issues still open after the last verify round. */
	remainingBlockers: ReviewIssue[]
	revised: boolean
	/**
	 * True when the chapter needs human attention but must not fail the step:
	 * blocker-severity findings survived every verify round, some scene's
	 * review/revision ended without a usable result, or a revision made the
	 * chapter uncompilable. Never thrown — the chapter proceeds to staging.
	 */
	needsAttention: boolean
	/** Scenes whose review or revision was blocked by content moderation. */
	policyBlocked: { sceneId?: string }[]
}

/** Minimal chapter input for the review loop; `WritingChapter` is structurally compatible. */
export interface ReviewInput {
	chapterId: string
	language: string
	paragraphs: readonly SourceParagraph[]
	terms?: Readonly<Record<string, string>>
	preview?: string
	bible?: string
	settings?: WorkSettings
}

export interface ReviewOptions {
	/** Cancellation propagated into every reviewer/writer request. */
	signal?: AbortSignal
	/** Scheduler execution shared across initial review, revision, and verification. */
	execution?: RunExecution
	/** Transport override (tests); defaults to `globalThis.fetch`. */
	fetch?: typeof globalThis.fetch
	writer: TextConnection
	reviewer: TextConnection
	script: Omit<CompileOptions, 'paragraphIds'>
	/** Scene-level concurrency; pass `production.textConcurrency` (default 6). */
	concurrency?: number
	/** Project database + work id enable kernel journal reuse across interruptions. */
	db?: DatabaseSync
	workId?: string
	events?: (event: AgentEvent) => void
	/**
	 * Writer preset: `temperature`/`topP` ride the revision run's requests,
	 * `maxTokens` caps the revision output budget, and `replacements` rewrite
	 * edit NVS text deterministically before compile (spec §4.3: all four
	 * fields live; revision is writer work).
	 */
	preset?: WriterPresetConfig
}

/** Verify-fixes re-check rounds after each fix pass (spec §4.4: at most 2). */
export const maxVerifyRounds = 2

// ---------------------------------------------------------------------------
// Output schemas
// ---------------------------------------------------------------------------

const reviewCategories = [
	'omission',
	'invention',
	'dialogue',
	'speaker',
	'inner',
	'sequence',
	'bible',
] as const
const severities = ['blocker', 'major', 'minor'] as const

const fidelityOutputSchema = obj({
	issues: arr(
		obj({
			category: oneOf(reviewCategories),
			severity: oneOf(severities),
			sourceRef: obj({ paragraphId: str(), quote: str() }),
			scriptRef: obj({ lineIds: arr(str()) }),
			problem: str({ minLength: 1 }),
			suggestedFix: opt(str()),
		}),
	),
})
type FidelitySubmission = {
	category: (typeof reviewCategories)[number]
	severity: (typeof severities)[number]
	sourceRef: { paragraphId: string; quote: string }
	scriptRef: { lineIds: string[] }
	problem: string
	suggestedFix?: string
}
type FidelityOutput = { issues: FidelitySubmission[] }

const styleOutputSchema = obj({
	issues: arr(
		obj({
			severity: oneOf(['major', 'minor'] as const),
			scriptRef: obj({ lineIds: arr(str()) }),
			problem: str({ minLength: 1 }),
			suggestedFix: opt(str()),
		}),
	),
})
type StyleSubmission = {
	severity: 'major' | 'minor'
	scriptRef: { lineIds: string[] }
	problem: string
	suggestedFix?: string
}
type StyleOutput = { issues: StyleSubmission[] }

const revisionOutputSchema = obj({
	edits: arr(
		obj({
			op: oneOf(['replace', 'insertAfter', 'delete'] as const),
			lineId: str({ minLength: 1 }),
			nvs: opt(str()),
			issueIds: arr(str()),
		}),
	),
	// The verifier replaces a fully applied edit set with the patched scene
	// text; the accepted output — and therefore the journaled result — carries
	// it, so the schema must admit it.
	patch: opt(str()),
})
export type RevisionEdit = {
	op: 'replace' | 'insertAfter' | 'delete'
	lineId: string
	nvs?: string
	issueIds: string[]
}
export type RevisionOutput = { edits: RevisionEdit[] }
type VerifiedRevisionOutput = RevisionOutput & { patch?: string }

const verificationOutputSchema = obj({
	results: arr(
		obj({
			issueId: str({ minLength: 1 }),
			status: oneOf(['fixed', 'not_fixed', 'regressed'] as const),
		}),
	),
})
type VerdictValue = 'fixed' | 'not_fixed' | 'regressed'
type VerificationOutput = {
	results: { issueId: string; status: VerdictValue }[]
}

// ---------------------------------------------------------------------------
// Shared formatting helpers
// ---------------------------------------------------------------------------

/** Render scene source paragraphs in the prompt-facing `[pNNNN] text` form. */
function taggedSource(paragraphs: readonly SourceParagraph[]): string {
	return paragraphs.map(({ id, text }) => `[${id}] ${text}`).join('\n\n')
}

function sceneParagraphs(
	chapter: ReviewInput,
	scene: CompiledScene['scene'],
): SourceParagraph[] {
	const from = chapter.paragraphs.findIndex(
		({ id }) => id === scene.source.from,
	)
	const to = chapter.paragraphs.findIndex(({ id }) => id === scene.source.to)
	if (from < 0 || to < from) return []
	return chapter.paragraphs
		.slice(from, to + 1)
		.map(({ id, text }) => ({ id, text }))
}

function lineIdsOf(scene: CompiledScene['scene']): string[] {
	return scene.lines.flatMap((line) =>
		line.type !== 'action' && line.id ? [line.id] : [],
	)
}

// ---------------------------------------------------------------------------
// Bible/glossary selectors (read-only tool backends)
// ---------------------------------------------------------------------------

function bibleSection(bible: string, selector: string) {
	const lines = bible.split('\n')
	const headings = lines.map((line) => line.match(/^(#{1,6})\s+(.+?)\s*#*$/))
	const start = headings.findIndex(
		(heading) =>
			heading?.[2].toLowerCase() === selector.toLowerCase() ||
			heading?.[2].split(/\s+/).includes(selector),
	)
	const startHeading = headings[start]
	if (!startHeading) return undefined
	const end = headings.findIndex(
		(heading, index) =>
			index > start &&
			heading !== null &&
			heading[1].length <= startHeading[1].length,
	)
	return lines.slice(start, end < 0 ? undefined : end).join('\n')
}

function selectBible(
	chapter: { bible?: string; terms?: Readonly<Record<string, string>> },
	args: Record<string, unknown>,
) {
	const section = typeof args.section === 'string' ? args.section : undefined
	const entry = typeof args.entry === 'string' ? args.entry : undefined
	if (section?.toLowerCase() === 'glossary') {
		const entries = Object.entries(chapter.terms ?? {})
		const from =
			args.from === undefined
				? 0
				: entries.findIndex(([key]) => key === args.from)
		const to =
			args.to === undefined
				? entries.length - 1
				: entries.findIndex(([key]) => key === args.to)
		if (entry !== undefined)
			return Object.fromEntries(entries.filter(([key]) => key === entry))
		if (from < 0 || (args.to !== undefined && to < from)) return undefined
		return Object.fromEntries(entries.slice(from, to + 1))
	}
	if (args.from !== undefined || args.to !== undefined) return undefined
	const bible = chapter.bible ?? ''
	const selected = section ? bibleSection(bible, section) : bible
	return entry && selected !== undefined
		? (bibleSection(selected, entry) ??
				selected
					.split('\n')
					.find((line) => line.split(/[\s|:]+/).includes(entry)))
		: selected
}

// ---------------------------------------------------------------------------
// Fidelity review (runAgent: out-of-range investigation tools)
// ---------------------------------------------------------------------------

type FidelityInput = {
	language: string
	sourceText: string
	sceneText: string
	paragraphIds: readonly string[]
	lineIds: readonly string[]
}

function fidelityTools(
	chapter: ReviewInput,
	inScene: ReadonlySet<string>,
): AgentTool<object, unknown>[] {
	const text = (body: string, isError = false) => ({
		content: [{ type: 'text' as const, text: body }],
		details: undefined,
		...(isError ? { isError: true } : {}),
	})
	const tools: AgentTool<object, unknown>[] = [
		{
			name: 'read_source',
			label: 'read_source',
			description:
				'Read an inclusive range of source paragraphs OUTSIDE the scene under review (the scene paragraphs are already in your context). Use this only to check context beyond the scene.',
			parameters: obj({ from: str(), to: str() }),
			execute: async (_id, args) => {
				const { from, to } = args as { from: string; to: string }
				const ids = chapter.paragraphs.map(({ id }) => id)
				const start = ids.indexOf(from)
				const end = ids.indexOf(to)
				if (start < 0 || end < start) {
					const nearby = ids.slice(
						Math.max(start - 1, 0),
						Math.max(start + 2, 3),
					)
					return text(
						`Invalid source range; paragraph ids of this chapter run ${ids[0]} to ${ids.at(-1)}; nearby: ${nearby.join(', ')}.`,
						true,
					)
				}
				const rows = chapter.paragraphs.slice(start, end + 1)
				if (rows.some(({ id }) => inScene.has(id)))
					return text(
						'The requested range overlaps the scene under review; those paragraphs are already in your context. Only request paragraphs outside the scene.',
						true,
					)
				return text(
					rows.map(({ id, text: body }) => `[${id}] ${body}`).join('\n\n'),
				)
			},
		},
		{
			name: 'find_term',
			label: 'find_term',
			description:
				'Look up the canonical written form of one original glossary term.',
			parameters: obj({ term: str() }),
			execute: async (_id, args) => {
				const { term } = args as { term: string }
				const value =
					chapter.terms && Object.hasOwn(chapter.terms, term)
						? chapter.terms[term]
						: null
				return text(
					value === null
						? `No glossary entry for ${term}.`
						: JSON.stringify({ term, written: value }),
					value === null,
				)
			},
		},
		{
			name: 'read_preview',
			label: 'read_preview',
			description: 'Read the chapter preview summary.',
			parameters: obj({}),
			execute: async () => text(chapter.preview ?? '(no chapter preview)'),
		},
		{
			name: 'read_bible',
			label: 'read_bible',
			description:
				'Read bible context. Select a Markdown section, an entry id, or an inclusive glossary range (section=glossary, from/to are term keys).',
			parameters: obj({
				section: opt(str()),
				entry: opt(str()),
				from: opt(str()),
				to: opt(str()),
			}),
			execute: async (_id, args) => {
				const value = selectBible(chapter, args as Record<string, unknown>)
				return text(
					value === undefined
						? 'Bible selector not found; use a section, entry, or glossary range.'
						: typeof value === 'string'
							? value || '(empty section)'
							: JSON.stringify(value),
					value === undefined,
				)
			},
		},
	]
	// Tools without backing data only confuse the model: drop them per chapter.
	return tools.filter((tool) => {
		if (tool.name === 'find_term')
			return Object.keys(chapter.terms ?? {}).length > 0
		if (tool.name === 'read_preview') return chapter.preview !== undefined
		if (tool.name === 'read_bible')
			return (
				chapter.bible !== undefined ||
				Object.keys(chapter.terms ?? {}).length > 0
			)
		return true
	})
}

const fidelityPrompt = loadPrompt('writing.review-fidelity')

function fidelitySpec(
	chapter: ReviewInput,
	paragraphTexts: ReadonlyMap<string, string>,
	inScene: ReadonlySet<string>,
): Omit<AgentSpec<FidelityInput, FidelityOutput>, 'scope'> {
	return {
		prompt: fidelityPrompt.ref,
		role: 'main',
		finishTool: {
			name: 'submit_review',
			description:
				'Submit every verified fidelity issue for this scene, or an empty issues array when the adaptation is faithful.',
		},
		system: (input) => [
			{
				title: 'role',
				body: fidelityPrompt.render({ language: input.language }),
			},
		],
		context: (input) => [
			{
				type: 'text',
				text: [
					`Scene source paragraphs (the full declared range of the scene):\n${input.sourceText}`,
					`Draft scene script under review (line ids as #xxxx suffixes):\n${input.sceneText}`,
				].join('\n\n'),
			},
		],
		task: () =>
			'Review the fidelity of the draft against its source and submit the verified issues through the submit_review tool.',
		tools: fidelityTools(chapter, inScene),
		output: fidelityOutputSchema,
		verifierVersion: '1',
		verify: (output, input) => {
			const lines = new Set(input.lineIds)
			const accepted: FidelitySubmission[] = []
			const rejected: { item: unknown; pointer: string; reason: string }[] = []
			for (const [index, issue] of output.issues.entries()) {
				const pointer = `/issues/${index}`
				if (!input.paragraphIds.includes(issue.sourceRef.paragraphId)) {
					rejected.push({
						item: issue,
						pointer,
						reason: `sourceRef.paragraphId ${issue.sourceRef.paragraphId} is not one of the scene source paragraphs (${input.paragraphIds.join(', ')}); cite the paragraph the evidence comes from`,
					})
					continue
				}
				if (!issue.problem.trim()) {
					rejected.push({
						item: issue,
						pointer,
						reason: 'empty problem description',
					})
					continue
				}
				const badLines = issue.scriptRef.lineIds.filter((id) => !lines.has(id))
				if (badLines.length) {
					rejected.push({
						item: issue,
						pointer,
						reason: `scriptRef.lineIds not in this scene: ${badLines.join(', ')}; cite only #xxxx ids printed at the end of draft lines (empty array for pure omissions)`,
					})
					continue
				}
				const text = paragraphTexts.get(issue.sourceRef.paragraphId) ?? ''
				if (!matchQuote(issue.sourceRef.quote, text).ok) {
					rejected.push({
						item: issue,
						pointer,
						reason: `quote not found in ${issue.sourceRef.paragraphId} (checked after NFKC/whitespace/quote-mark normalization plus fuzzy matching); copy a verbatim span of the source paragraph`,
					})
					continue
				}
				accepted.push(issue)
			}
			return { accepted: { issues: accepted }, rejected }
		},
		budget: { turns: 8, softAt: 5 },
		onExhausted: 'finalize',
	}
}

// ---------------------------------------------------------------------------
// Style review (runStructured on the kernel since window 02, now line-anchored)
// ---------------------------------------------------------------------------

type StyleInput = {
	language: string
	sceneText: string
	lineIds: readonly string[]
}

const stylePrompt = loadPrompt('writing.review-style')

function styleSpec(): Omit<AgentSpec<StyleInput, StyleOutput>, 'scope'> {
	return {
		prompt: stylePrompt.ref,
		role: 'main',
		finishTool: {
			name: 'submit_style_review',
			description:
				'Submit the style review findings for this scene; use an empty issues array when the prose reads cleanly.',
		},
		system: (input) => [
			{
				title: 'role',
				body: stylePrompt.render({ language: input.language }),
			},
		],
		context: (input) => [
			{
				type: 'text',
				text: `Scene script under review (line ids as #xxxx suffixes):\n${input.sceneText}`,
			},
		],
		task: () =>
			'Review the prose style of the scene and submit the findings through the submit_style_review tool.',
		tools: [],
		output: styleOutputSchema,
		verifierVersion: '1',
		verify: (output, input) => {
			const lines = new Set(input.lineIds)
			const accepted: StyleSubmission[] = []
			const rejected: { item: unknown; pointer: string; reason: string }[] = []
			for (const [index, issue] of output.issues.entries()) {
				const bad = issue.scriptRef.lineIds.filter((id) => !lines.has(id))
				if (bad.length) {
					rejected.push({
						item: issue,
						pointer: `/issues/${index}`,
						reason: `scriptRef.lineIds not in this scene: ${bad.join(', ')}; cite only #xxxx ids printed at the end of draft lines`,
					})
					continue
				}
				if (!issue.problem.trim()) {
					rejected.push({
						item: issue,
						pointer: `/issues/${index}`,
						reason: 'empty problem description',
					})
					continue
				}
				accepted.push(issue)
			}
			return { accepted: { issues: accepted }, rejected }
		},
		budget: { turns: 2, softAt: 1 },
		onExhausted: 'finalize',
	}
}

// ---------------------------------------------------------------------------
// Revision spec (writer): line-anchored edits, blocker/major only
// ---------------------------------------------------------------------------

type RevisionPresetInput = {
	temperature?: number
	topP?: number
	maxTokens?: number
	replacements: readonly { find: string; replace: string }[]
}

type RevisionInput = {
	language: string
	sceneText: string
	sourceText: string
	issues: readonly {
		id: string
		category: string
		severity: string
		lineIds: readonly string[]
		problem: string
		suggestedFix?: string
	}[]
	lineIds: readonly string[]
	preset?: RevisionPresetInput
	script: Omit<CompileOptions, 'makeId' | 'speakers' | 'customMarks'> & {
		speakers: string[]
		customMarks?: string[]
	}
}

const revisePrompt = loadPrompt('writing.revise-scene')

function revisionSpec(
	outputTokens: number | undefined,
): Omit<AgentSpec<RevisionInput, VerifiedRevisionOutput>, 'scope'> {
	return {
		prompt: revisePrompt.ref,
		role: 'writing',
		finishTool: {
			name: 'submit_revision',
			description:
				'Submit the line-anchored edits that fix the review findings, covering every finding.',
		},
		system: (input) => [
			{
				title: 'role',
				body: revisePrompt.render({ language: input.language }),
			},
		],
		context: (input) => [
			{
				type: 'text',
				text: [
					`Scene source paragraphs:\n${input.sourceText}`,
					`Draft scene script to repair (line ids as #xxxx suffixes):\n${input.sceneText}`,
					`Review findings to fix:\n${input.issues
						.map(
							(issue) =>
								`- ${issue.id} [${issue.category}/${issue.severity}] lines ${issue.lineIds.map((id) => `#${id}`).join(' ') || '(omission)'}: ${issue.problem}` +
								(issue.suggestedFix
									? ` Suggested fix: ${issue.suggestedFix}`
									: ''),
						)
						.join('\n')}`,
				].join('\n\n'),
			},
		],
		task: () =>
			'Repair exactly what the findings demand and submit the line edits through the submit_revision tool.',
		tools: [],
		output: revisionOutputSchema,
		verifierVersion: '1',
		verify: verifyRevision,
		submissionMode: 'atomic',
		budget: { turns: 2, softAt: 1, ...(outputTokens ? { outputTokens } : {}) },
		onExhausted: 'escalate',
	}
}

function verifyRevision(
	output: RevisionOutput,
	input: RevisionInput,
): Verdict<VerifiedRevisionOutput> {
	const lines = new Set(input.lineIds)
	const issueIds = new Set(input.issues.map(({ id }) => id))
	const anchors = new Map<string, Set<RevisionEdit['op']>>()
	const problems: string[] = []
	const reject = (reason: string) => ({
		accepted: { edits: [] },
		rejected: [
			{
				item: output.edits,
				pointer: '/edits',
				reason,
			},
		],
	})
	for (const [
		index,
		{ lineId, op, nvs, issueIds: referenced },
	] of output.edits.entries()) {
		const pointer = `/edits/${index}`
		if (!lines.has(lineId))
			problems.push(
				`${pointer}: lineId #${lineId} is not a line of the draft scene`,
			)
		const ops = anchors.get(lineId) ?? new Set<RevisionEdit['op']>()
		if (ops.has(op) || ops.has('delete') || (op === 'delete' && ops.size > 0))
			problems.push(
				`${pointer}: conflicting edits for lineId #${lineId}; combine into one edit or pair one replace with one insertAfter`,
			)
		ops.add(op)
		anchors.set(lineId, ops)
		if (op !== 'delete' && !nvs?.trim())
			problems.push(
				`${pointer}: ${op} edits must carry the new NVS text in nvs`,
			)
		const unknownIssues = referenced.filter((id) => !issueIds.has(id))
		if (unknownIssues.length)
			problems.push(
				`${pointer}: unknown issue ids: ${unknownIssues.join(', ')}`,
			)
		if (!referenced.length)
			problems.push(
				`${pointer}: every edit must reference at least one finding in issueIds`,
			)
	}
	if (problems.length) return reject(problems.join('\n'))
	if (!output.edits.length) return reject('Submit at least one edit.')
	const patched = applyRevisionEdits(
		input.sceneText,
		output.edits.map((edit) =>
			edit.nvs === undefined
				? edit
				: {
						...edit,
						nvs: applyReplacements(edit.nvs, input.preset?.replacements ?? []),
					},
		),
	)
	// Preflight with local IDs; only the chosen patch uses the real allocator.
	let nextId = 0
	const trial = compileScript(patched, {
		...input.script,
		makeId: (bytes) => (nextId++).toString(16).padStart(bytes * 2, '0'),
	})
	if (!trial.ok) {
		const errors = trial.diagnostics.filter(({ code }) => code.startsWith('E_'))
		return reject(
			`The patched scene does not compile:\n${formatDiagnostics(errors)}`,
		)
	}
	if (trial.scenes.length !== 1)
		return reject('The patched draft must contain exactly one scene.')
	return { accepted: { edits: [], patch: patched }, rejected: [] }
}

// ---------------------------------------------------------------------------
// Verify-fixes spec (reviewer): per-finding verdicts on the revised lines
// ---------------------------------------------------------------------------

type VerifyInput = {
	language: string
	findings: readonly {
		id: string
		category: string
		severity: string
		problem: string
		suggestedFix?: string
		quote: string
		paragraphId: string
	}[]
	sceneText: string
	sourceText: string
}

const verifyFixesPrompt = loadPrompt('writing.verify-fixes')

function verificationSpec(): Omit<
	AgentSpec<VerifyInput, VerificationOutput>,
	'scope'
> {
	return {
		prompt: verifyFixesPrompt.ref,
		role: 'main',
		finishTool: {
			name: 'verify_fixes',
			description:
				'Submit the per-finding verdicts of this revision round: fixed, not_fixed or regressed.',
		},
		system: (input) => [
			{
				title: 'role',
				body: verifyFixesPrompt.render({ language: input.language }),
			},
		],
		context: (input) => [
			{
				type: 'text',
				text: [
					`Findings under verification:\n${input.findings
						.map(
							(finding) =>
								`- ${finding.id} [${finding.category}/${finding.severity}]: ${finding.problem}` +
								(finding.suggestedFix
									? ` Suggested fix: ${finding.suggestedFix}`
									: '') +
								`\n  cited source (${finding.paragraphId}): “${finding.quote}”`,
						)
						.join('\n')}`,
					`Revised draft scene after the edit round (line ids as #xxxx suffixes; lines without an id are new):\n${input.sceneText}`,
					`Scene source paragraphs:\n${input.sourceText}`,
				].join('\n\n'),
			},
		],
		task: () =>
			'Judge each finding against the revised lines and submit the verdicts through the verify_fixes tool.',
		tools: [],
		output: verificationOutputSchema,
		verifierVersion: '1',
		verify: (output, input) => {
			const ids = new Set(input.findings.map(({ id }) => id))
			const seen = new Set<string>()
			const accepted: VerificationOutput['results'] = []
			const rejected: { item: unknown; pointer: string; reason: string }[] = []
			for (const [index, result] of output.results.entries()) {
				const pointer = `/results/${index}`
				if (!ids.has(result.issueId)) {
					rejected.push({
						item: result,
						pointer,
						reason: `unknown issue id ${result.issueId}; judge only the findings listed above`,
					})
					continue
				}
				if (seen.has(result.issueId)) {
					rejected.push({
						item: result,
						pointer,
						reason: `duplicate verdict for ${result.issueId}`,
					})
					continue
				}
				seen.add(result.issueId)
				accepted.push(result)
			}
			return { accepted: { results: accepted }, rejected }
		},
		budget: { turns: 2, softAt: 1 },
		onExhausted: 'finalize',
	}
}

// ---------------------------------------------------------------------------
// Edit application
// ---------------------------------------------------------------------------

const lineIdSuffix = / #([0-9a-f]{4})\s*$/

/**
 * Apply line-anchored edits to one scene's NVS text. Anchor positions are the
 * `#xxxx` suffixes of text lines; replacement/inserted lines never carry an id
 * (compile allocates fresh ones). The scene/source header is preserved
 * verbatim, so source coverage and staging commands untouched by any edit keep
 * their positions.
 */
export function applyRevisionEdits(
	sceneText: string,
	edits: readonly RevisionEdit[],
): string {
	const raw = sceneText.trimEnd().split('\n')
	const headerEnd = raw.findIndex((line) => /^\s*source\s/.test(line))
	const header = raw.slice(0, headerEnd + 1)
	const body = raw.slice(headerEnd + 1).filter((line) => line.trim().length > 0)
	const byId = new Map(
		body.flatMap((line, index) => {
			const match = lineIdSuffix.exec(line)
			return match ? ([[match[1], index]] as const) : []
		}),
	)
	// Apply in descending anchor order so positions never shift under earlier
	// edits of the same batch.
	const ordered = [...edits]
		.map((edit) => ({ edit, index: byId.get(edit.lineId) }))
		.filter(
			(entry): entry is { edit: RevisionEdit; index: number } =>
				entry.index !== undefined,
		)
		.sort((a, b) => b.index - a.index)
	for (const { edit, index } of ordered) {
		switch (edit.op) {
			case 'replace':
				body.splice(index, 1, edit.nvs?.trimEnd() ?? '')
				break
			case 'insertAfter':
				body.splice(index + 1, 0, edit.nvs?.trimEnd() ?? '')
				break
			case 'delete':
				body.splice(index, 1)
				break
		}
	}
	return [...header, '', ...body].join('\n').trimEnd()
}

// ---------------------------------------------------------------------------
// Orchestration
// ---------------------------------------------------------------------------

function reviewContext(
	connection: TextConnection,
	options: ReviewOptions,
	preset?: WriterPresetConfig,
): AgentContext {
	const { execution } = options
	const model = buildTextModel(connection)
	const stream = createTextStream({
		fetch: options.fetch,
		...(execution ? { execution, retryOwner: 'transport' as const } : {}),
	})
	const deadlineMs = execution?.remainingMs()
	const { temperature, topP } = preset ?? {}
	return {
		model,
		stream: (current, context, streamOptions) =>
			usagePhase('review', () =>
				stream(current, context, {
					...streamOptions,
					apiKey: connection.apiKey,
					signal: streamOptions?.signal ?? options.signal,
					...(temperature !== undefined ? { temperature } : {}),
					...(topP !== undefined ? { samplingParams: { top_p: topP } } : {}),
				} as Parameters<typeof stream>[2]),
			),
		apiKey: connection.apiKey,
		db: options.db,
		signal: options.signal,
		events: options.events,
		...(execution
			? {
					policy: {
						retryOwner: execution.retryOwner,
						maxRetries: execution.remainingRetries(),
						...(deadlineMs !== undefined ? { deadlineMs } : {}),
					},
				}
			: {}),
	}
}

type LaneResult =
	| { kind: 'ok'; issues: ReviewIssue[] }
	| { kind: 'failed' }
	| { kind: 'policy_blocked' }

function laneOutcome<O>(
	result:
		| { status: 'ok'; value: O }
		| { status: 'partial'; value: O; unresolved?: unknown }
		| { status: 'escalated' }
		| { status: 'policy_blocked' },
	map: (value: O) => ReviewIssue[],
): LaneResult {
	if (result.status === 'policy_blocked') return { kind: 'policy_blocked' }
	if (result.status === 'escalated') return { kind: 'failed' }
	const issues = map(result.value)
	// A `partial` review lane that produced zero verified issues never actually
	// assessed the scene: every submission was rejected or the budget ran out
	// mid-investigation. Treating it as a clean "no issues" review would hide
	// the gap — the scene is unassessed and the chapter must be flagged.
	if (result.status === 'partial' && issues.length === 0)
		return { kind: 'failed' }
	return { kind: 'ok', issues }
}

async function reviewSceneLanes(
	chapter: ReviewInput,
	scene: CompiledScene['scene'],
	settings: WorkSettings,
	reviewer: AgentContext,
	options: ReviewOptions,
	batchAbort: AbortController,
): Promise<{ fidelity?: LaneResult; style?: LaneResult }> {
	const sceneText = formatScene(scene)
	const paragraphs = sceneParagraphs(chapter, scene)
	const inScene = new Set(paragraphs.map(({ id }) => id))
	const paragraphTexts = new Map(paragraphs.map((p) => [p.id, p.text]))
	const lines = lineIdsOf(scene)
	const jobs: (() => Promise<
		[lane: 'fidelity' | 'style', result: LaneResult]
	>)[] = []
	if (settings.fidelityReview) {
		const spec = fidelitySpec(chapter, paragraphTexts, inScene)
		const input: FidelityInput = {
			language: chapter.language,
			sourceText: taggedSource(paragraphs),
			sceneText,
			paragraphIds: paragraphs.map(({ id }) => id),
			lineIds: lines,
		}
		jobs.push(() =>
			runAgent(
				{
					...spec,
					scope: {
						workId: options.workId,
						stage: 'review',
						chapterId: chapter.chapterId,
						sceneId: scene.id,
						key: `review:fidelity:${chapter.chapterId}:${scene.id ?? scene.source.from}`,
					},
				},
				input,
				reviewer,
			).then((result) => [
				'fidelity' as const,
				laneOutcome(result, (value: FidelityOutput) =>
					value.issues.map((issue) => ({
						id: '',
						category: issue.category as ReviewCategory,
						severity: issue.severity,
						sourceRef: issue.sourceRef,
						scriptRef: { lineIds: issue.scriptRef.lineIds },
						problem: issue.problem,
						...(issue.suggestedFix ? { suggestedFix: issue.suggestedFix } : {}),
						sceneId: scene.id,
					})),
				),
			]),
		)
	}
	if (settings.styleReview) {
		const spec = styleSpec()
		const input: StyleInput = {
			language: chapter.language,
			sceneText,
			lineIds: lines,
		}
		jobs.push(() =>
			runStructured(
				{
					...spec,
					scope: {
						workId: options.workId,
						stage: 'review',
						chapterId: chapter.chapterId,
						sceneId: scene.id,
						key: `review:style:${chapter.chapterId}:${scene.id ?? scene.source.from}`,
					},
				},
				input,
				reviewer,
			).then((result) => [
				'style' as const,
				laneOutcome(result, (value: StyleOutput) =>
					value.issues.map((issue) => ({
						id: '',
						category: 'style' as const,
						severity: issue.severity,
						sourceRef: { paragraphId: scene.source.from, quote: '' },
						scriptRef: { lineIds: issue.scriptRef.lineIds },
						problem: issue.problem,
						...(issue.suggestedFix ? { suggestedFix: issue.suggestedFix } : {}),
						sceneId: scene.id,
					})),
				),
			]),
		)
	}
	const settled = await Promise.allSettled(
		jobs.map(async (job) => {
			try {
				return await job()
			} catch (error) {
				batchAbort.abort(error)
				throw error
			}
		}),
	)
	const out: { fidelity?: LaneResult; style?: LaneResult } = {}
	for (const result of settled) {
		if (result.status === 'rejected') throw result.reason
		const [lane, outcome] = result.value
		out[lane] = outcome
	}
	return out
}

/**
 * Review one chapter end to end (spec §4.4): per scene, fidelity and style
 * lanes in parallel; scenes concurrent; revision by line-anchored edits
 * covering blocker/major only; verify-fixes re-checks bounded by
 * `maxVerifyRounds`; remaining blockers surface as `needsAttention` — this
 * function throws only for errors such as transport failure or cancellation.
 */
export async function reviewChapter(
	chapter: ReviewInput,
	draft: { scenes: CompiledScene[] },
	options: ReviewOptions,
): Promise<ReviewOutcome> {
	const settings = chapter.settings ?? defaultWorkSettings()
	if (!settings.fidelityReview && !settings.styleReview)
		return {
			scenes: draft.scenes,
			issues: [],
			remainingBlockers: [],
			revised: false,
			needsAttention: false,
			policyBlocked: [],
		}

	const lanes = pool(Math.max(1, Math.floor(options.concurrency ?? 6)))

	// --- round 0: initial review; scenes concurrent, lanes parallel ---------
	const batchAbort = new AbortController()
	const parentSignals: AbortSignal[] = []
	if (options.signal) parentSignals.push(options.signal)
	if (options.execution) parentSignals.push(options.execution.signal)
	const signal = AbortSignal.any([batchAbort.signal, ...parentSignals])
	signal.throwIfAborted()
	const reviewer = reviewContext(options.reviewer, { ...options, signal })
	const settled = await Promise.allSettled(
		draft.scenes.map((compiled) =>
			lanes.run(
				async () => {
					try {
						return await reviewSceneLanes(
							chapter,
							compiled.scene,
							settings,
							reviewer,
							options,
							batchAbort,
						)
					} catch (error) {
						batchAbort.abort(error)
						throw error
					}
				},
				{ signal },
			),
		),
	)
	batchAbort.signal.throwIfAborted()
	signal.throwIfAborted()
	const reviewed = settled.map((result) => {
		if (result.status === 'rejected') throw result.reason
		return result.value
	})
	// Chapter-wide stable issue ids, deduped on content fingerprint.
	const allIssues: ReviewIssue[] = []
	const seen = new Set<string>()
	const stamp = (issue: ReviewIssue): ReviewIssue | undefined => {
		const fingerprint = JSON.stringify([
			issue.category,
			issue.severity,
			issue.sourceRef,
			issue.scriptRef.lineIds,
			issue.problem,
		])
		if (seen.has(fingerprint)) return undefined
		seen.add(fingerprint)
		const stamped = {
			...issue,
			id: `rv${String(allIssues.length + 1).padStart(2, '0')}`,
		}
		allIssues.push(stamped)
		return stamped
	}

	const policyBlocked: { sceneId?: string }[] = []
	type SceneState = {
		index: number
		scene: CompiledScene['scene']
		sceneText: string
		open: ReviewIssue[]
		failed: boolean
		revised: boolean
	}
	const states: SceneState[] = draft.scenes.map((compiled, index) => {
		const lanesOut = reviewed[index]
		const sceneIssues: ReviewIssue[] = []
		let failed = false
		for (const lane of [lanesOut.fidelity, lanesOut.style]) {
			if (!lane) continue
			if (lane.kind === 'policy_blocked') {
				policyBlocked.push({ sceneId: compiled.scene.id })
				failed = true
				continue
			}
			if (lane.kind === 'failed') {
				failed = true
				continue
			}
			for (const issue of lane.issues) {
				const stamped = stamp(issue)
				if (stamped) sceneIssues.push(stamped)
			}
		}
		return {
			index,
			scene: compiled.scene,
			sceneText: formatScene(compiled.scene),
			// minor findings are reported but never revised (spec §4.4).
			open: sceneIssues.filter((issue) => issue.severity !== 'minor'),
			failed,
			revised: false,
		}
	})

	// --- fix + verify loop per scene, verify rounds bounded -----------------
	const fixAbort = new AbortController()
	const fixSignal = AbortSignal.any([fixAbort.signal, ...parentSignals])
	const fixOptions = { ...options, signal: fixSignal }
	const contexts = {
		reviewer: reviewContext(options.reviewer, fixOptions),
		writer: reviewContext(options.writer, fixOptions, options.preset),
	}
	const { makeId, speakers, customMarks, ...scriptOptions } = options.script
	const script = {
		...scriptOptions,
		speakers: [...speakers],
		customMarks: customMarks ? [...customMarks] : undefined,
	}
	const fixScene = async (state: SceneState) => {
		for (let round = 1; round <= maxVerifyRounds; round++) {
			fixSignal.throwIfAborted()
			const paragraphs = sceneParagraphs(chapter, state.scene)
			const revisionInput: RevisionInput = {
				language: chapter.language,
				sceneText: state.sceneText,
				sourceText: taggedSource(paragraphs),
				issues: state.open.map((issue) => ({
					id: issue.id,
					category: issue.category,
					severity: issue.severity,
					lineIds: issue.scriptRef.lineIds,
					problem: issue.problem,
					...(issue.suggestedFix ? { suggestedFix: issue.suggestedFix } : {}),
				})),
				lineIds: lineIdsOf(state.scene),
				// Compile settings participate in the revision journal's input hash.
				script: {
					...script,
					paragraphIds: paragraphs.map(({ id }) => id),
					sceneIds: state.scene.id ? [state.scene.id] : undefined,
				},
				...(options.preset
					? {
							preset: {
								...(options.preset.temperature !== undefined
									? { temperature: options.preset.temperature }
									: {}),
								...(options.preset.topP !== undefined
									? { topP: options.preset.topP }
									: {}),
								...(options.preset.maxTokens !== undefined
									? { maxTokens: options.preset.maxTokens }
									: {}),
								replacements: options.preset.replacements.map(
									({ find, replace }) => ({ find, replace }),
								),
							},
						}
					: {}),
			}
			const revision = await runStructured(
				{
					...revisionSpec(options.preset?.maxTokens),
					scope: {
						workId: options.workId,
						stage: 'review',
						chapterId: chapter.chapterId,
						sceneId: state.scene.id,
						key: `review:fix:${chapter.chapterId}:${state.scene.id ?? state.scene.source.from}:r${round}`,
					},
				},
				revisionInput,
				contexts.writer,
			)
			fixSignal.throwIfAborted()
			if (revision.status === 'policy_blocked') {
				state.failed = true
				return { sceneId: state.scene.id }
			}
			const patched =
				revision.status === 'escalated' ? undefined : revision.value.patch
			if (!patched) {
				state.failed = true
				break
			}
			const trial = compileScript(patched, { ...revisionInput.script, makeId })
			if (!trial.ok || trial.scenes.length !== 1) {
				state.failed = true
				break
			}
			state.scene = trial.scenes[0].scene
			state.sceneText = formatScene(state.scene)
			state.revised = true

			const verification = await runStructured(
				{
					...verificationSpec(),
					scope: {
						workId: options.workId,
						stage: 'review',
						chapterId: chapter.chapterId,
						sceneId: state.scene.id,
						key: `review:verify:${chapter.chapterId}:${state.scene.id ?? state.scene.source.from}:r${round}`,
					},
				},
				{
					language: chapter.language,
					findings: state.open.map((issue) => ({
						id: issue.id,
						category: issue.category,
						severity: issue.severity,
						problem: issue.problem,
						...(issue.suggestedFix ? { suggestedFix: issue.suggestedFix } : {}),
						quote: issue.sourceRef.quote,
						paragraphId: issue.sourceRef.paragraphId,
					})),
					sceneText: state.sceneText,
					sourceText: taggedSource(paragraphs),
				} satisfies VerifyInput,
				contexts.reviewer,
			)
			fixSignal.throwIfAborted()
			if (verification.status === 'policy_blocked') {
				state.failed = true
				return { sceneId: state.scene.id }
			}
			if (verification.status === 'escalated') {
				state.failed = true
				break
			}
			const verdicts = new Map<string, VerdictValue>()
			for (const entry of verification.value.results)
				verdicts.set(entry.issueId, entry.status)
			// A missing verdict counts as open: the reviewer saw the finding in
			// its input and did not clear it.
			state.open = state.open.filter(
				(issue) => verdicts.get(issue.id) !== 'fixed',
			)
			if (!state.open.length) break
		}
	}
	const fixed = await Promise.allSettled(
		states
			.filter((state) => state.open.length)
			.map((state) =>
				lanes.run(
					async () => {
						try {
							return await fixScene(state)
						} catch (error) {
							fixAbort.abort(error)
							throw error
						}
					},
					{ signal: fixSignal },
				),
			),
	)
	fixAbort.signal.throwIfAborted()
	fixSignal.throwIfAborted()
	for (const result of fixed) {
		if (result.status === 'rejected') throw result.reason
		if (result.value) policyBlocked.push(result.value)
	}
	let needsAttention = states.some((state) => state.failed)

	// --- final chapter-wide compile with stable ids --------------------------
	const anyRevised = states.some((state) => state.revised)
	let finalScenes = draft.scenes
	if (anyRevised) {
		const text = states.map((state) => state.sceneText).join('\n\n')
		const compiled = compileScript(text, {
			...script,
			makeId,
			paragraphIds: chapter.paragraphs.map(({ id }) => id),
			previous: draft.scenes.map(({ scene }) => scene),
			sceneIds: draft.scenes
				.map(({ scene }) => scene.id)
				.filter((id): id is string => id !== undefined),
		})
		if (compiled.ok) {
			finalScenes = compiled.scenes
		} else {
			// The revision must never make the chapter worse: fall back to the
			// original scenes wholesale and flag the chapter.
			needsAttention = true
		}
	}

	const remainingBlockers: ReviewIssue[] = []
	for (const state of states)
		for (const issue of state.open) remainingBlockers.push(issue)
	if (remainingBlockers.some((issue) => issue.severity === 'blocker'))
		needsAttention = true

	return {
		scenes: finalScenes,
		issues: allIssues,
		remainingBlockers,
		revised: anyRevised && finalScenes !== draft.scenes,
		needsAttention,
		policyBlocked,
	}
}
