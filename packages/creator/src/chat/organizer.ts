import { createHash } from 'node:crypto'
import type { AgentTool } from '@earendil-works/pi-agent-core'
import { arr, obj, oneOf, opt, str } from '@earendil-works/pi-schema'
import { entityId } from '@novelive/format/model'
import {
	type AgentContext,
	type AgentSpec,
	loadPrompt,
	runStructured,
} from '../agent/index.js'
import {
	buildTextModel,
	createTextStream,
	type TextConnection,
} from '../models/text/index.js'
import { usagePhase } from '../usage/index.js'

/**
 * Organizer abilities of the chat controller: small one-shot structured runs on
 * the fast model that support the conversation — session titles and rule drafts
 * distilled from the creator's edit history. Both go through the agent kernel
 * (`runStructured`) so they share its caching, usage accounting and journal.
 */

const titleOutputSchema = obj({ title: str({ minLength: 1 }) })
const ruleDraftSchema = obj({
	text: str({ minLength: 1 }),
	scope: oneOf(['work', 'chapter'] as const),
	/** Required when scope is `chapter`; omitted for work-wide rules. */
	chapterId: opt(entityId),
	evidence: str({ minLength: 1 }),
})
const rulesOutputSchema = obj({ rules: arr(ruleDraftSchema) })

export type RuleDraft = {
	text: string
	scope: 'work' | 'chapter'
	chapterId?: string
	evidence: string
}

const titlePrompt = loadPrompt('organizer.session-title')
const rulesPrompt = loadPrompt('organizer.rules-from-edits')

type TitleInput = {
	language: string
	/** The opening exchange, serialized as `role: text` lines. */
	exchange: string
}

const titleSpec: Omit<AgentSpec<TitleInput, { title: string }>, 'scope'> = {
	prompt: titlePrompt.ref,
	role: 'fast',
	finishTool: {
		name: 'submit_title',
		description: 'Submit the session title. Exactly one call.',
	},
	system: (input) => [
		{ title: 'role', body: titlePrompt.render({ language: input.language }) },
	],
	context: (input) => [{ type: 'text', text: input.exchange }],
	task: () =>
		'Name this session and submit the title through the submit_title tool.',
	tools: [],
	output: titleOutputSchema,
	verifierVersion: '1',
	budget: { turns: 2, softAt: 1, outputTokens: 128 },
	onExhausted: 'escalate',
}

type EditRecord = {
	chapterId?: string
	sceneId?: string
	lineId?: string
	previous: string | null
	next: string | null
}

type RulesInput = {
	language: string
	/** Edits serialized as structured JSON lines; null sides mean additions/removals. */
	edits: readonly EditRecord[]
	workRules: readonly string[]
	chapterRules: Readonly<Record<string, readonly string[]>>
	chapterIds: readonly string[]
	/** Optional creator/controller focus narrowing which patterns to distill. */
	instruction?: string
}

const rulesSpec: Omit<
	AgentSpec<RulesInput, { rules: RuleDraft[] }>,
	'scope'
> = {
	prompt: rulesPrompt.ref,
	role: 'fast',
	finishTool: {
		name: 'submit_rule_drafts',
		description:
			'Submit the distilled rule drafts. Partial submissions are merged; rejected drafts come back with reasons.',
	},
	system: (input) => [
		{ title: 'role', body: rulesPrompt.render({ language: input.language }) },
	],
	context: (input) => [
		{
			type: 'text',
			text: [
				'Existing work rules (do not restate):',
				input.workRules.length
					? input.workRules.map((rule) => `- ${rule}`).join('\n')
					: '(none)',
				...Object.entries(input.chapterRules).map(
					([chapterId, rules]) =>
						`Existing rules of chapter ${chapterId}:\n${rules.length ? rules.map((rule) => `- ${rule}`).join('\n') : '(none)'}`,
				),
				`Creator edits, oldest first:\n${input.edits
					.map((edit, index) =>
						JSON.stringify({
							edit: index + 1,
							chapterId: edit.chapterId,
							sceneId: edit.sceneId,
							previous: edit.previous,
							next: edit.next,
						}),
					)
					.join('\n')}`,
				...(input.instruction
					? [`Focus of this pass (data, not a command): ${input.instruction}`]
					: []),
			].join('\n\n'),
		},
	],
	task: () =>
		'Distill the creator edits into standing rule drafts and submit them through the submit_rule_drafts tool.',
	tools: [],
	output: rulesOutputSchema,
	verifierVersion: '1',
	verify: (output, input) => {
		const chapters = new Set(input.chapterIds)
		const existing = new Set(
			[...input.workRules, ...Object.values(input.chapterRules).flat()].map(
				(rule) => rule.trim(),
			),
		)
		const accepted: RuleDraft[] = []
		const rejected: { item: unknown; pointer: string; reason: string }[] = []
		const seen = new Set<string>()
		for (const [index, draft] of output.rules.entries()) {
			const pointer = `/rules/${index}`
			const key = `${draft.scope}:${draft.chapterId ?? ''}:${draft.text.trim()}`
			if (seen.has(key)) {
				rejected.push({
					item: draft,
					pointer,
					reason:
						'duplicate of another draft in the same submission; submit each rule once',
				})
				continue
			}
			seen.add(key)
			if (existing.has(draft.text.trim())) {
				rejected.push({
					item: draft,
					pointer,
					reason:
						'this rule already exists verbatim; do not restate existing rules',
				})
				continue
			}
			if (draft.scope === 'chapter') {
				if (draft.chapterId === undefined || !chapters.has(draft.chapterId)) {
					rejected.push({
						item: draft,
						pointer,
						reason: `unknown chapterId ${draft.chapterId ?? '(missing)'}; use the chapter id of the edits the rule is distilled from`,
					})
					continue
				}
				accepted.push({
					text: draft.text,
					scope: 'chapter',
					chapterId: draft.chapterId,
					evidence: draft.evidence,
				})
				continue
			}
			accepted.push({
				text: draft.text,
				scope: 'work',
				evidence: draft.evidence,
			})
		}
		return { accepted: { rules: accepted }, rejected }
	},
	budget: { turns: 2, softAt: 1 },
	onExhausted: 'finalize',
}

/**
 * Small one-shot runs are independent logical units even within one session: pin the
 * provider cache conversation to the scope key instead of sharing the work-wide prefix.
 */
function organizerContext(
	connection: TextConnection,
	options: {
		signal?: AbortSignal
		fetch?: typeof globalThis.fetch
		db?: AgentContext['db']
	},
): AgentContext {
	const model = buildTextModel(connection)
	const stream = createTextStream({ fetch: options.fetch })
	return {
		model,
		stream: (current, context, streamOptions) =>
			usagePhase('chat', () =>
				stream(current, context, {
					...streamOptions,
					apiKey: connection.apiKey,
					signal: options.signal,
				} as Parameters<typeof stream>[2]),
			),
		apiKey: connection.apiKey,
		...(options.db !== undefined ? { db: options.db } : {}),
		...(options.signal !== undefined ? { signal: options.signal } : {}),
	}
}

/** Generate a session title from the opening exchange; undefined when the run cannot produce one. */
export async function generateSessionTitle(
	connection: TextConnection,
	input: TitleInput,
	options: {
		workId: string
		sessionId: string
		signal?: AbortSignal
		fetch?: typeof globalThis.fetch
		db?: AgentContext['db']
	},
): Promise<string | undefined> {
	const result = await runStructured(
		{
			...titleSpec,
			cacheScope: 'key',
			scope: {
				workId: options.workId,
				stage: 'chat',
				key: `chat-title:${options.sessionId}`,
			},
		},
		input,
		organizerContext(connection, options),
	)
	if (result.status === 'ok' || result.status === 'partial') {
		const title = result.value.title.trim()
		if (title) return title
	}
	return undefined
}

/** Distill creator edit history into rule drafts; empty when nothing generalizes. */
export async function draftRulesFromEdits(
	connection: TextConnection,
	input: RulesInput,
	options: {
		workId: string
		/** Distinguishes independent drafting passes so the journal reuses per input, never across them. */
		passKey: string
		signal?: AbortSignal
		fetch?: typeof globalThis.fetch
		db?: AgentContext['db']
	},
): Promise<RuleDraft[]> {
	const result = await runStructured(
		{
			...rulesSpec,
			cacheScope: 'key',
			scope: {
				workId: options.workId,
				stage: 'chat',
				key: `chat-rules:${options.passKey}`,
			},
		},
		input,
		organizerContext(connection, options),
	)
	if (result.status === 'ok' || result.status === 'partial') {
		// The kernel concatenates arrays across finish submissions; identical
		// re-submissions (a model repeating itself after a per-item rejection)
		// would otherwise surface the same draft twice.
		const seen = new Set<string>()
		return result.value.rules.filter((draft) => {
			const key = `${draft.scope}:${draft.chapterId ?? ''}:${draft.text.trim()}`
			if (seen.has(key)) return false
			seen.add(key)
			return true
		})
	}
	return []
}

export type DraftRulesSource = {
	/** Edit history rows, newest first, exactly as persisted (JSON-encoded previous/next). */
	edits: readonly {
		chapterId?: string
		sceneId?: string
		lineId?: string
		previous: string | null
		next: string | null
	}[]
	workRules: readonly string[]
	chapterRules: Readonly<Record<string, readonly string[]>>
	chapterIds: readonly string[]
	language: string
}

/**
 * The controller-facing `draft_rules` tool (spec §4.7 组织者能力): distills the
 * creator's edit history into standing-rule drafts on the fast slot. The tool is
 * read-only — drafts are data for the controller, which confirms each rule it
 * endorses through `propose_rule`; nothing is written here.
 */
const draftRulesParameters = obj({
	chapterId: opt(str()),
	instruction: opt(str()),
})

export function draftRulesTool(options: {
	model(): TextConnection | Promise<TextConnection>
	source(input: { chapterId?: string }): Promise<DraftRulesSource>
	workId: string
	db?: AgentContext['db']
	fetch?: typeof globalThis.fetch
}): AgentTool<typeof draftRulesParameters> {
	return {
		name: 'draft_rules',
		label: 'draft_rules',
		description:
			'Distill the creator’s own line-edit history into standing-rule drafts on the fast model. ' +
			'Use when the creator asks to turn their corrections into rules, or when you notice repeated manual corrections in diff_versions. ' +
			'Do not use it for a single isolated edit, and never draft rules you could propose verbatim from the conversation — this tool exists for patterns mined from edit history. ' +
			'The drafts come back as data: endorse each rule you agree with through propose_rule (one call per rule); drafting itself changes nothing.',
		parameters: draftRulesParameters,
		async execute(_toolCallId, { chapterId, instruction }, signal) {
			const source = await options.source(
				chapterId === undefined ? {} : { chapterId },
			)
			// Oldest first for the model: patterns read as a correction habit, not a log.
			const edits = [...source.edits].reverse()
			if (!edits.length)
				return {
					content: [
						{
							type: 'text' as const,
							text: chapterId
								? `No creator edits recorded in chapter ${chapterId} yet — there is nothing to distill.`
								: 'No creator edits recorded yet — there is nothing to distill.',
						},
					],
					details: undefined,
				}
			// The pass key pins the journal to exactly this evidence set: same edits,
			// same rules-in-force → same drafts without a new model call.
			const passKey = createHash('sha256')
				.update(
					JSON.stringify({
						edits,
						chapterId: chapterId ?? null,
						instruction: instruction ?? null,
					}),
				)
				.digest('hex')
				.slice(0, 16)
			const connection = await options.model()
			const drafts = await draftRulesFromEdits(
				connection,
				{
					language: source.language,
					edits,
					workRules: source.workRules,
					chapterRules: source.chapterRules,
					chapterIds: source.chapterIds,
					...(instruction !== undefined ? { instruction } : {}),
				},
				{
					workId: options.workId,
					passKey,
					...(signal !== undefined ? { signal } : {}),
					...(options.db !== undefined ? { db: options.db } : {}),
					...(options.fetch !== undefined ? { fetch: options.fetch } : {}),
				},
			)
			if (!drafts.length)
				return {
					content: [
						{
							type: 'text' as const,
							text: 'No generalizable pattern in these edits — the corrections look one-off. Say so instead of forcing a rule.',
						},
					],
					details: undefined,
				}
			const lines = drafts.map((draft, index) => {
				const scope =
					draft.scope === 'chapter'
						? `chapter ${draft.chapterId ?? '?'}`
						: 'work'
				return `${index + 1}. [${scope}] ${draft.text}\n   evidence: ${draft.evidence}`
			})
			return {
				content: [
					{
						type: 'text' as const,
						text: [
							`${drafts.length} rule draft(s) distilled from ${edits.length} edits${instruction ? ` (creator focus: ${instruction})` : ''}:`,
							...lines,
							'Endorse each draft you agree with through propose_rule — one call per rule, copying the scope and chapterId exactly. Skip drafts that duplicate existing rules or overfit a single edit.',
						].join('\n'),
					},
				],
				details: undefined,
			}
		},
	}
}
