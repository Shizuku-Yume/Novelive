import { compileScript, formatScript } from '@novelive/format/script'
import { AgentRunError } from '../../agent/index.js'
import { contentRevision } from '../../editor/history/storage'
import { TextModelError } from '../../models/text'
import {
	type ReviewOutcome,
	reviewChapter,
	type WriteChapterResult,
	writeChapterScript,
	writeOneScene,
} from '../../pipeline/writing'
import { ProductionTaskError, type StepContext } from '../../scheduler/chapter'
import { productionDraftPath as draft } from '../production-checkpoint'
import { commitChapter } from './commit'
import { input } from './input'
import { closeLedger } from './ledger'
import type { WorkerState } from './state'

export function compiled(
	script: string,
	paragraphs: readonly { id: string }[],
	scriptOptions: Omit<Parameters<typeof compileScript>[1], 'paragraphIds'>,
) {
	const result = compileScript(script, {
		...scriptOptions,
		paragraphIds: paragraphs.map(({ id }) => id),
	})
	if (!result.ok)
		throw new Error(result.diagnostics.map(({ message }) => message).join('; '))
	return result
}

/**
 * Step error mapping: kernel runs wrap the underlying model failure in an
 * AgentRunError that carries the same provider classification on `code`; read
 * it off either shape so a transport outage (network/429) or a moderation
 * refusal classifies as a retryable step failure rather than an opaque final
 * one. Anything else stays a final failure.
 */
export async function step<T>(run: () => Promise<T>) {
	try {
		return await run()
	} catch (error) {
		const code =
			error instanceof TextModelError
				? error.code
				: error instanceof AgentRunError
					? error.code
					: undefined
		const retriesUsed =
			error instanceof TextModelError || error instanceof AgentRunError
				? error.retriesUsed
				: undefined
		const retryOwner =
			error instanceof TextModelError || error instanceof AgentRunError
				? error.retryOwner
				: undefined
		if (code === 'timed_out')
			throw new ProductionTaskError(
				'final',
				error instanceof Error ? error.message : String(error),
				'timed_out',
				{ retriesUsed, retryOwner },
			)
		if (code === 'network' || code === 'moderation')
			throw new ProductionTaskError(
				code === 'moderation' ? 'moderation' : 'transient',
				error instanceof Error ? error.message : String(error),
				code,
				{ retriesUsed, retryOwner },
			)
		throw error
	}
}

export function writeStep(state: WorkerState, ctx: StepContext) {
	return step(async () => {
		const { project, fetch } = state
		const shared = await input(state, ctx, !ctx.resumingBudget)
		// Plan once, then write scenes in order against the plan — the
		// orchestration lives inside the pipeline; the worker supplies the
		// context pack, the ledger and the writer connection, and consumes
		// the compiled chapter. Journal reuse (per scene, keyed by input
		// hash) replaces the former per-chapter resume checkpoint file.
		const result: WriteChapterResult = await writeChapterScript(
			shared.writeInput,
			{
				connection: state.models.writer,
				script: shared.scriptOptions,
				signal: ctx.signal,
				fetch,
				db: project.database,
				...(ctx.execution ? { execution: ctx.execution } : {}),
			},
		)
		// Content-policy blocks are rewritten per scene with the red lines
		// (spec §4.9): only the blocked scene is rewritten, never the
		// chapter, and the red-lined rewrite is itself a single scene.write
		// run — journal reuse keeps every other scene untouched. A scene
		// still blocked afterwards stays in the draft as its best-effort
		// text and is flagged below.
		const scenes = [...result.scenes]
		let script = result.script
		const stillBlocked: number[] = []
		if (result.policyBlockedScenes.length) {
			// The red line rides per rewrite, never chapter-wide: scene.write
			// renders it as the mandatory constraint of this one run while the
			// other scenes keep their journal-reused results untouched. The
			// rewrite keys on the plan scene's original range, so a retry
			// reuses it through the journal instead of writing again.
			const redLines = [
				'Keep the adaptation non-graphic. Use implication instead of explicit detail.',
			]
			for (const index of result.policyBlockedScenes) {
				ctx.signal.throwIfAborted()
				const blocked = scenes[index]
				if (!blocked) continue
				const planScene = result.plan.scenes[index]
				if (!planScene) continue
				const rewritten = await writeOneScene(
					{
						...shared.writeInput,
						redLines,
						scene: planScene,
						rewrite: { currentNvs: blocked.nvs },
					},
					{
						connection: state.models.writer,
						script: shared.scriptOptions,
						signal: ctx.signal,
						fetch,
						db: project.database,
						...(ctx.execution ? { execution: ctx.execution } : {}),
					},
				)
				if (rewritten.policyBlocked) {
					stillBlocked.push(index)
					continue
				}
				scenes[index] = {
					...blocked,
					nvs: rewritten.nvs,
					needsAttention: rewritten.needsAttention,
					proposedMarks: [...blocked.proposedMarks, ...rewritten.proposedMarks],
				}
			}
			script = scenes.map(({ nvs }) => nvs.trimEnd()).join('\n\n')
		}
		ctx.signal.throwIfAborted()
		// A chapter that does not compile cannot advance to review or
		// stage, so the step fails here with compiler diagnostics. The run journal
		// preserves every finished scene, so a retry only rewrites the
		// broken ones instead of the chapter. Partial scenes that do
		// compile advance normally and are flagged below.
		// A locally invalid scene can compile with the chapter's stage state.
		// Recompile that best-effort draft to preserve its generated line IDs.
		const canReuseCompile =
			script === result.script &&
			(!result.ok || !scenes.some(({ diagnostics }) => diagnostics))
		const output = canReuseCompile
			? {
					ok: result.ok,
					scenes: result.compiled,
					diagnostics: result.compileDiagnostics ?? [],
				}
			: compileScript(script, {
					...shared.scriptOptions,
					paragraphIds: shared.paragraphs.map(({ id }) => id),
					sceneIds: undefined,
				})
		if (!output.ok)
			throw new Error(
				`Chapter script does not compile: ${output.diagnostics
					.map(({ message }) => message)
					.join('; ')}`,
			)
		// The ledger closes on what was actually written — even partial
		// scenes carry continuity facts the next chapter needs.
		const { clean: ledgerClean, ledger } = await closeLedger(
			state,
			ctx.chapterId,
			output.scenes,
			shared,
			ctx.signal,
		)
		// Attention is judged on the post-rewrite scenes, not the
		// pre-rewrite chapter aggregate: a scene whose moderation block was
		// rewritten clean no longer needs attention (spec §4.9) — only a
		// degraded plan, a still-blocked scene, or a scene that never
		// converged does.
		const needsAttention =
			result.plan.needsAttention ||
			result.plan.failure?.kind === 'policy_blocked' ||
			stillBlocked.length > 0 ||
			scenes.some((scene) => scene.needsAttention)
		if (needsAttention || !ledgerClean)
			ctx.recordStepIssue?.(
				stillBlocked.length
					? `${stillBlocked.length} 个场景被内容审核拦截，降敏重写仍被拦截，剧本可能需要人工处理。`
					: '写作未完全通过校验，剧本可能需要人工处理。',
			)
		await commitChapter(
			state,
			ctx,
			contentRevision(shared.writeInput),
			script,
			ledger,
			[
				...new Map(
					scenes
						.flatMap(({ proposedMarks }) => proposedMarks)
						.map((mark) => [mark.name, mark] as const),
				).values(),
			],
		)
	})
}

export function reviewStep(state: WorkerState, ctx: StepContext) {
	return step(async () => {
		const { project, work, models, fetch } = state
		const shared = await input(state, ctx)
		const script = (await project.readFile(draft(ctx.chapterId))).toString()
		const beforeScenes = compiled(
			script,
			shared.paragraphs,
			shared.scriptOptions,
		).scenes
		// Fidelity and style review run per scene in parallel inside the
		// pipeline; revision applies line-anchored edits, verification
		// re-checks them at most twice, and surviving blockers flag the
		// chapter instead of failing it (spec §4.4).
		const outcome: ReviewOutcome = await reviewChapter(
			{
				chapterId: ctx.chapterId,
				language: shared.language,
				paragraphs: shared.paragraphs,
				terms: Object.fromEntries(
					shared.bible.glossary.map(({ original, written }) => [
						original,
						written,
					]),
				),
				...(shared.preview?.summary ? { preview: shared.preview.summary } : {}),
				bible: JSON.stringify(shared.bible),
				settings: shared.settings,
			},
			{
				scenes: beforeScenes,
			},
			{
				writer: models.writer,
				reviewer: models.reviewer,
				script: shared.scriptOptions,
				concurrency: models.textConcurrency,
				preset: shared.writeInput.preset,
				signal: ctx.signal,
				...(ctx.execution ? { execution: ctx.execution } : {}),
				fetch,
				db: project.database,
				workId: work.workId,
			},
		)
		ctx.signal.throwIfAborted()
		// Revision changes what the chapter established: close the ledger
		// on the revised script so next chapter's continuity is accurate.
		const { clean: ledgerClean, ledger } = await closeLedger(
			state,
			ctx.chapterId,
			outcome.scenes,
			shared,
			ctx.signal,
		)
		if (outcome.needsAttention || !ledgerClean)
			ctx.recordStepIssue?.(
				outcome.remainingBlockers.length
					? `审稿仍有 ${outcome.remainingBlockers.length} 条未解决的问题，剧本可能需要人工处理。`
					: '审稿未完全通过，剧本可能需要人工处理。',
			)
		const revised = formatScript(outcome.scenes.map(({ scene }) => scene))
		const unchanged =
			revised === formatScript(beforeScenes.map(({ scene }) => scene))
		await commitChapter(
			state,
			ctx,
			contentRevision([shared.writeInput, script]),
			revised,
			ledger,
			undefined,
			unchanged,
		)
	})
}
