import type { DatabaseSync } from 'node:sqlite'
import type { AgentTool } from '@earendil-works/pi-agent-core'
import {
	loadPrompt,
	type ProviderLimiter,
	type RunPolicy,
} from '../agent/index.js'
import type { ChatJobEvent, CommandOutput } from '../contract'
import type { TextConnection } from '../models/text'
import type { ReplayOptions } from '../replay'
import type { TaskBudgetLimits } from '../usage'
import type { ChatMessage, Part, Turn } from './store'
import type { SubagentLimits, SubagentModels } from './subagent'
import type { ProposalActions } from './tools'

export type Status = 'streaming' | 'done' | 'cancelled' | 'failed'
export type ChatEvent = {
	type: 'chat.message'
	payload: {
		workId: string
		sessionId: string
		headId: string
		message: ChatMessage
		status: Status
		/**
		 * Session title after an organizer retitle (spec §4.7): present only on
		 * the terminal emit of the run that renamed the session, so the panel
		 * can refresh its session list without a reload.
		 */
		title?: string
		/**
		 * The parent user row for turns started by a fresh user message.
		 * Workflow-job results are injected entirely in the background: the
		 * synthetic user row exists only in the store, and the assistant
		 * message's parentId would dangle in any open panel, hiding the whole
		 * report turn until a manual reload. Regular sends leave this
		 * undefined — the panel already optimistic-echoes their user row.
		 */
		user?: ChatMessage
	}
}
export interface ChatOptions {
	database: DatabaseSync
	workId: string
	cacheDir: string
	mainModel(): TextConnection | Promise<TextConnection>
	summaryModel?(): TextConnection | Promise<TextConnection>
	/** Fast-model connection for the one-shot session-title run (organizer ability). */
	titleModel?(): TextConnection | Promise<TextConnection>
	/** Creator-facing language for organizer side outputs (session titles). */
	language?: string
	readTools?: AgentTool[]
	/**
	 * Organizer abilities exposed to the controller as tools (draft_rules).
	 * Unlike `readTools` entries these are not shared with sub-agents: drafting
	 * spends the fast model and belongs to the main loop only.
	 */
	organizerTools?:
		| AgentTool[]
		| ((context: { fetch: typeof globalThis.fetch }) => AgentTool[])
	proposals?: ProposalActions
	/**
	 * Specialist sub-agent models resolved from the configured roles
	 * (spec §4.7): investigator, continuity checker, bible auditor. Roles
	 * absent here are excluded from `spawn_agent`.
	 */
	children?: SubagentModels
	/** Per-batch/per-run fan-out, concurrency, and timeout limits for sub-agents. */
	subagentLimits?: SubagentLimits
	/** Shared task-level resource budget across the controller and all sub-agents. */
	taskBudget?: TaskBudgetLimits
	/** Optional cross-entry provider concurrency limiter shared with production. */
	limiter?: ProviderLimiter
	/** Optional reliability policy overrides for main chat runs. */
	runPolicy?: Omit<RunPolicy, 'signal'>
	/** Optional reliability policy overrides for specialist sub-agents. */
	subagentPolicy?: Omit<RunPolicy, 'signal'>
	replay?: ReplayOptions
	/**
	 * Called synchronously when the count of busy runs (active assistant
	 * turns + watched workflow jobs) changes, starting from the first
	 * non-zero transition. The creator host folds this into power-save
	 * accounting; listeners must be cheap and non-throwing.
	 */
	onActiveRunsChange?(activeRuns: number): void
	emit(event: ChatEvent): void
	/**
	 * Workflow-job lifecycle events (`chat.job` on the wire). Separate channel
	 * so chat.message payload typing stays narrow for consumers; the desktop
	 * runtime forwards both onto the same IPC event stream.
	 */
	emitJob?(event: ChatJobEvent): void
	/**
	 * Boundary error channel for failures that surface inside background turn
	 * execution, job watchers and context-transform hooks — positions with no
	 * caller left to propagate to (§1 form 2). Required so a failure can never
	 * vanish silently: production wires it to the creator-process error log.
	 */
	onError(error: unknown): void
}
export type Active = {
	controller: AbortController
	message: ChatMessage
	preview: Part[]
	turn: Turn
	/** Projected parent user row for background-injected turns (job results). */
	user?: ChatMessage
	task?: Promise<void>
}
export type Resolution = CommandOutput<'proposal.resolve'>

/** Main controller turn budget (spec §4.7): soft reminder, then a forced tool-less wrap-up. */
export const mainBudget = { turns: 40, softAt: 30 }

export const mainPromptAsset = loadPrompt('chat.main')
