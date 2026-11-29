import { createHash } from 'node:crypto'
import type { AgentTool } from '@earendil-works/pi-agent-core'
import {
	arr,
	obj,
	oneOf,
	opt,
	type Static,
	str,
} from '@earendil-works/pi-schema'
import {
	type AgentContext,
	AgentRunError,
	type AgentSpec,
	getRolePolicy,
	loadPrompt,
	type RunPolicy,
	runAgent,
} from '../agent/index.js'
import {
	buildTextModel,
	createTextStream,
	type TextConnection,
} from '../models/text/index.js'
import { usagePhase } from '../usage/index.js'

/**
 * Typed specialist sub-agents of the chat controller (spec §4.7): investigator,
 * continuity checker and bible auditor. The controller delegates through
 * `spawn_agent` — several specialists in one parallel batch when the question
 * has independent sides — and receives back only structured Findings; the
 * specialist's own conversation never enters the controller's transcript, so
 * no output escaping is needed. Each specialist runs on the agent kernel
 * (`runAgent`) with the session's read-only tools, a 15-turn budget with the
 * same soft reminder and forced finish as every kernel run. The journal scope
 * key hashes the brief (role + task + scope ids + known facts), so a dispatch
 * the controller repeats verbatim — after a retry or a branched resend —
 * reuses the earlier findings instead of spending the model again, while any
 * change to the brief re-investigates against current project state.
 */

export type SubagentRole =
	| 'investigator'
	| 'continuity_checker'
	| 'bible_auditor'

export const subagentRoles: readonly SubagentRole[] = [
	'investigator',
	'continuity_checker',
	'bible_auditor',
]

const subagentPromptIds: Record<SubagentRole, string> = {
	investigator: 'chat.investigator',
	continuity_checker: 'chat.continuity-checker',
	bible_auditor: 'chat.bible-auditor',
}

const claimSchema = obj({
	text: str({ minLength: 1 }),
	evidenceIds: arr(str({ minLength: 1 })),
	confidence: oneOf(['high', 'medium', 'low'] as const),
})

const findingsOutputSchema = obj({
	claims: arr(claimSchema),
	openQuestions: arr(str()),
})

type Findings = Static<typeof findingsOutputSchema>
type FindingsInput = {
	language: string
	goal: string
	scopeIds: readonly string[]
	knownFacts: readonly string[]
}

/** One parallel delegation unit inside a `spawn_agent` call. */
export type SubagentDispatch = {
	role: SubagentRole
	task: string
	scopeIds?: string[]
	knownFacts?: string[]
}

export type SubagentStatus =
	| 'done'
	| 'partial'
	| 'timed_out'
	| 'policy_blocked'
	| 'failed'

export type SubagentOutcome = {
	findings: Findings
	status: SubagentStatus
	reason?: string
}

/**
 * Configured specialist models, keyed by role: `projectChat` resolves each role
 * from the configured production roles. Roles absent here cannot be dispatched
 * and are excluded from the `spawn_agent` enum.
 */
export type SubagentModels = Partial<
	Record<SubagentRole, () => TextConnection | Promise<TextConnection>>
>
function emptyFindings(): Findings {
	return { claims: [], openQuestions: [] }
}

function subagentContext(
	connection: TextConnection,
	options: {
		signal?: AbortSignal
		fetch?: typeof globalThis.fetch
		db?: AgentContext['db']
		parentRunId?: string
		policy?: RunPolicy
	},
): AgentContext {
	const model = buildTextModel(connection)
	const stream = createTextStream({
		fetch: options.fetch,
		...(options.policy?.idleMs !== undefined
			? { idleMs: options.policy.idleMs }
			: {}),
		...(options.policy?.retryOwner !== undefined
			? { retryOwner: options.policy.retryOwner }
			: {}),
		...(options.policy?.maxRetries !== undefined
			? { turnRetries: options.policy.maxRetries }
			: {}),
	})
	return {
		model,
		stream: (current, context, streamOptions) =>
			usagePhase('chat', () =>
				stream(current, context, {
					...streamOptions,
					apiKey: connection.apiKey,
					signal: streamOptions?.signal ?? options.signal,
					// The kernel widens `toolChoice` to `unknown` for its per-API forced
					// finish choice; the transport narrows it back to its own union.
				} as Parameters<typeof stream>[2]),
			),
		apiKey: connection.apiKey,
		...(options.db !== undefined ? { db: options.db } : {}),
		...(options.signal !== undefined ? { signal: options.signal } : {}),
		...(options.parentRunId !== undefined
			? { parentRunId: options.parentRunId }
			: {}),
		...(options.policy !== undefined ? { policy: options.policy } : {}),
	}
}

function subagentSpec(
	role: SubagentRole,
	tools: AgentTool[],
	workId: string,
	key: string,
): AgentSpec<FindingsInput, Findings> {
	const prompt = loadPrompt(subagentPromptIds[role])
	return {
		prompt: prompt.ref,
		role: 'main',
		finishTool: {
			name: 'submit_findings',
			description:
				'Submit structured findings: claims with their evidence ids, plus questions the investigation could not answer. Partial submissions are merged.',
		},
		system: (input) => [
			{ title: 'role', body: prompt.render({ language: input.language }) },
		],
		context: (input) => [
			{
				type: 'text',
				text: [
					`Goal:\n${input.goal}`,
					...(input.scopeIds.length
						? [
								`In scope (start here; widen only when the goal requires it):\n${input.scopeIds.map((id) => `- ${id}`).join('\n')}`,
							]
						: []),
					...(input.knownFacts.length
						? [
								`Facts the controller already established (do not re-verify unless they bear on the goal):\n${input.knownFacts.map((fact) => `- ${fact}`).join('\n')}`,
							]
						: []),
				].join('\n\n'),
			},
		],
		task: () =>
			'Investigate the goal with the read-only tools and submit your findings through the submit_findings tool.',
		tools,
		output: findingsOutputSchema,
		budget: { turns: 15, softAt: 11 },
		onExhausted: 'finalize',
		cacheScope: 'key',
		scope: { workId, stage: 'chat', key },
	}
}

/**
 * Run one specialist delegation to completion. Returns the structured findings
 * regardless of how the run ended — partial findings on budget exhaustion or
 * moderation, empty findings when the specialist never submitted — plus the
 * run status for the UI card. Throws only for caller cancellation and model
 * errors, which the tool surface treats as delegation failures.
 */
export async function runSubagent(
	connection: TextConnection,
	tools: AgentTool[],
	dispatch: SubagentDispatch,
	options: {
		workId: string
		language: string
		signal?: AbortSignal
		fetch?: typeof globalThis.fetch
		db?: AgentContext['db']
		parentRunId?: string
		policy?: Omit<RunPolicy, 'signal'>
	},
): Promise<SubagentOutcome> {
	// The journal scope key pins the brief, not the call site: hashing the
	// canonical dispatch fields (same passKey pattern as draft_rules) means a
	// byte-identical brief reuses the finished run whatever tool call or
	// session dispatched it, and a reworded brief re-investigates.
	const briefKey = createHash('sha256')
		.update(
			JSON.stringify({
				role: dispatch.role,
				task: dispatch.task,
				scopeIds: dispatch.scopeIds ?? [],
				knownFacts: dispatch.knownFacts ?? [],
			}),
		)
		.digest('hex')
		.slice(0, 16)
	const spec = subagentSpec(
		dispatch.role,
		tools,
		options.workId,
		`chat-subagent:${dispatch.role}:${briefKey}`,
	)
	const input: FindingsInput = {
		language: options.language,
		goal: dispatch.task,
		scopeIds: dispatch.scopeIds ?? [],
		knownFacts: dispatch.knownFacts ?? [],
	}
	const policy = getRolePolicy(dispatch.role, {
		...options.policy,
		...(options.signal !== undefined ? { signal: options.signal } : {}),
	})
	try {
		const result = await runAgent(spec, input, {
			...subagentContext(connection, { ...options, policy }),
			// Specialist briefs share no stable prefix across delegations; the journal
			// scope key already pins reuse, and a per-brief cache session keeps long
			// investigations out of one another's cache conversation.
			sessionId: `${options.workId}:${subagentPromptIds[dispatch.role]}:${briefKey}`,
		})
		switch (result.status) {
			case 'ok':
				return { findings: result.value, status: 'done' }
			case 'partial':
				return { findings: result.value, status: 'partial' }
			case 'policy_blocked':
				return {
					findings: emptyFindings(),
					status: 'policy_blocked',
					reason:
						result.at.detail ??
						'Specialist investigation was blocked by content policy',
				}
			case 'escalated':
				return {
					findings: emptyFindings(),
					status: 'failed',
					reason: result.reason,
				}
		}
	} catch (error) {
		if (error instanceof AgentRunError && error.kind === 'timed_out') {
			return {
				findings: emptyFindings(),
				status: 'timed_out',
				reason: error.message,
			}
		}
		throw error
	}
}

/** Render findings for the controller: compact, id-anchored, structurally isolated data. */
export function renderFindings(findings: Findings): string {
	const sections: string[] = []
	if (findings.claims.length) {
		sections.push(
			findings.claims
				.map((claim) => {
					const evidence = claim.evidenceIds.length
						? ` [${claim.evidenceIds.join(', ')}]`
						: ' [no evidence]'
					return `- (${claim.confidence}) ${claim.text}${evidence}`
				})
				.join('\n'),
		)
	} else {
		sections.push('(no findings)')
	}
	if (findings.openQuestions.length) {
		sections.push(
			`Open questions:\n${findings.openQuestions.map((question) => `- ${question}`).join('\n')}`,
		)
	}
	return sections.join('\n')
}

/**
 * Build the controller's `spawn_agent` tool. Roles without a configured
 * specialist are excluded from the enum, so the model can only dispatch what
 * can actually run. Every delegation in one call executes together inside the
 * tool — parallel by construction — and reports a per-specialist section, so
 * one failure never discards the others' findings.
 */
export function spawnTool(
	roles: readonly SubagentRole[],
	delegate: (
		toolCallId: string,
		dispatch: SubagentDispatch,
		index: number,
	) => Promise<SubagentOutcome>,
): AgentTool[] {
	if (!roles.length) return []
	const parameters = obj({
		delegations: arr(
			obj({
				role: oneOf(roles as unknown as [SubagentRole]),
				task: str({ minLength: 1 }),
				scopeIds: opt(arr(str({ minLength: 1 }))),
				knownFacts: opt(arr(str())),
			}),
			{ minItems: 1 },
		),
	})
	const tool: AgentTool<typeof parameters> = {
		name: 'spawn_agent',
		label: '委派子任务',
		description:
			'Delegate read-only investigations to specialist sub-agents with fresh context, in parallel. ' +
			'Use for cross-chapter or otherwise broad questions: investigator locates facts/quotes/scenes, continuity_checker verifies consistency, bible_auditor audits bible entries against the source text. ' +
			'Write each task as a complete brief: the specialist sees nothing of this conversation, only its task, scope ids, known facts and the read tools. ' +
			'Returns structured findings (claims with evidence ids and confidence, plus open questions) — not a conversation. ' +
			'Do not use for questions you can answer with one or two lookups yourself. DO NOT sleep, poll, or duplicate a subagent’s work.',
		parameters,
		constrainedSampling: { type: 'json_schema', strict: 'prefer' },
		async execute(toolCallId, { delegations }) {
			const results = await Promise.all(
				delegations.map(async (dispatch, index) => {
					try {
						return {
							dispatch,
							outcome: await delegate(toolCallId, dispatch, index),
						}
					} catch (error) {
						return {
							dispatch,
							outcome: undefined,
							error: error instanceof Error ? error.message : String(error),
						}
					}
				}),
			)
			const statusSuffix: Record<SubagentStatus, string> = {
				done: '',
				partial: ' (incomplete)',
				timed_out: ' (timed out)',
				policy_blocked: ' (policy blocked)',
				failed: ' (failed)',
			}
			const sections = results.map(({ dispatch, outcome, error }) => {
				const heading = `[${dispatch.role}] ${dispatch.task.replace(/\s+/g, ' ').trim()}`
				if (outcome === undefined)
					return `${heading}\nDelegation failed: ${error ?? 'unknown error'}`
				const suffix = statusSuffix[outcome.status]
				const body = renderFindings(outcome.findings)
				const detail =
					outcome.reason && outcome.status !== 'done'
						? `\nReason: ${outcome.reason}`
						: ''
				return `${heading}${suffix}\n${body}${detail}`
			})
			return {
				content: [{ type: 'text' as const, text: sections.join('\n\n') }],
				details: undefined,
			}
		},
	}
	return [tool]
}

export type { Findings }
