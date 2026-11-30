import type { DatabaseSync } from 'node:sqlite'
import type {
	LedgerNarrative,
	StageState,
	WorkSettings,
} from '@novelive/format/model'
import type {
	CompiledScene,
	CompileOptions,
	Diagnostic,
} from '@novelive/format/script'
import type { AgentEvent, RunExecution } from '../../agent/index.js'
import type { ContextPack } from '../../context/index.js'
import type { TextConnection } from '../../models/text'
import type { ProposedMark } from './marks'

/**
 * Shared contracts of the two-step writer pipeline (spec §4.3):
 * `chapter.plan` splits the chapter into scenes once, `scene.write` writes
 * each scene in order against the plan. These types are consumed by the
 * production worker (slice C), the review loop (slice B) and the editor
 * rewrite path (slice D) — changing them is a cross-slice decision.
 */

/** One scene of the chapter plan. `from`/`to` are source paragraph ids. */
export interface PlanScene {
	/** Zero-based position in writing order. */
	index: number
	title: string
	from: string
	to: string
	/** Bible character ids allowed as speakers in this scene. */
	cast: string[]
	location?: string
	beats: string[]
	targetLines: number
}

export interface ChapterPlan {
	scenes: PlanScene[]
	/**
	 * True when no verified model plan exists (partial/escalated/policy_blocked)
	 * and the writer planned per scene directly from the source paragraphs —
	 * never fabricated by the pipeline; the chapter is flagged 需要处理.
	 */
	needsAttention: boolean
}

/** Why `chapter.plan` produced no verified model output. */
export type PlanFailure =
	| { kind: 'policy_blocked' }
	| { kind: 'escalated'; reason: string }

/** Writer preset: every field is live configuration consumed by scene.write. */
export interface WriterPresetConfig {
	/** Free-form style guidance, rendered into the system prompt. */
	style: string
	/** Hard constraints, rendered into the system prompt. */
	constraints: string
	/** Sampling temperature forwarded to the model request. */
	temperature?: number
	/** Nucleus sampling forwarded as `top_p` where the API accepts it. */
	topP?: number
	/** Output token cap for this role; replaces the model default. */
	maxTokens?: number
	/** Deterministic find/replace applied to model output before compile. */
	replacements: readonly { find: string; replace: string }[]
}

export interface WriteChapterInput {
	workId: string
	chapterId: string
	language: string
	/** Every source paragraph of the chapter, in document order. */
	paragraphs: readonly { id: string; text: string }[]
	/** Deterministic context assembly; serialized into the first user message. */
	contextPack: ContextPack
	/** Continuity ledger the previous chapter closed with. */
	ledger?: { stage: StageState; narrative: LedgerNarrative }
	/** Mandatory red lines (desensitization rewrites). */
	redLines?: readonly string[]
	settings?: WorkSettings
	/** Propose new text-effect marks alongside the scene. */
	proposeMarks?: boolean
	preset: WriterPresetConfig
}

export interface WriteSceneInput extends WriteChapterInput {
	/** The scene of the plan being written. */
	scene: PlanScene
	/** Last visible line of the previous scene (continuity hand-off). */
	previousEnding?: string
	/**
	 * Rewrite mode: the existing scene text plus the creator instruction.
	 * The output must cover exactly `rewrite.from`-`rewrite.to`.
	 */
	rewrite?: { instruction?: string; currentNvs: string }
}

export interface SceneWriteOutcome {
	index: number
	title: string
	/** Scene NVS after deterministic replacements and id assignment; best effort even when not compiling. */
	nvs: string
	/** True when the run hit the turn cap, escalated, or the draft never compiled cleanly — the scene is flagged 需要处理. */
	needsAttention: boolean
	/** True when content moderation blocked the run; the caller may retry with red lines. */
	policyBlocked: boolean
	proposedMarks: ProposedMark[]
	unresolved: { pointer: string; reason: string }[]
	/** Compile diagnostics of the final draft when it does not compile cleanly. */
	diagnostics?: Diagnostic[]
	runId: string
}

export interface WriteChapterResult {
	/** Every scene compiled and the chapter compile passes. */
	ok: boolean
	/** Whole-chapter NVS (scenes joined), ready for `draft.nvs`. */
	script: string
	/**
	 * Compiled scenes with assigned line ids — the review loop's draft. When a
	 * scene never compiled it is absent here (and flagged in `scenes`); the
	 * entry order and ids always match `script`.
	 */
	compiled: CompiledScene[]
	scenes: SceneWriteOutcome[]
	/** Chapter-wide deduplicated mark proposals. */
	markSuggestions: ProposedMark[]
	needsAttention: boolean
	/** Indexes of scenes blocked by content policy. */
	policyBlockedScenes: number[]
	plan: ChapterPlan & { failure?: PlanFailure }
	compileDiagnostics?: Diagnostic[]
}

export interface WriteOptions {
	/** Writer role connection (writing slot). */
	connection: TextConnection
	/** Compile inputs minus the paragraph ids, which the pipeline owns. */
	script: Omit<CompileOptions, 'paragraphIds'>
	signal?: AbortSignal
	fetch?: typeof globalThis.fetch
	/** Project database for the run journal; omit to bypass reuse. */
	db?: DatabaseSync
	events?: (event: AgentEvent) => void
	/** Shared stage execution carrying end-to-end deadline, retry owner, and retry budget. */
	execution?: RunExecution
}
