import type { DatabaseSync } from 'node:sqlite'
import type { WorkSettings } from '@novelive/format/model'
import type { CompiledScene, CompileOptions } from '@novelive/format/script'
import type { AgentEvent, RunExecution } from '../../agent/index.js'
import type { TextConnection } from '../../models/text'
import type { WriterPresetConfig } from './types.js'

/**
 * Public contract of the chapter review loop (spec §4.4) — consumed by
 * production wiring (slice C). Pure types plus the verify-round bound; the
 * orchestration lives in `review.ts`, the lane and fix specs in the sibling
 * `review-*.ts` files.
 */

export type SourceParagraph = { id: string; text: string }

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
