import { type ContinuityLedger, projectFiles } from '@novelive/format/model'
import type { CompiledScene } from '@novelive/format/script'
import { formatScript } from '@novelive/format/script'
import { AgentRunError } from '../../agent/index.js'
import { TextModelError } from '../../models/text'
import {
	prepareLedger,
	publishedScriptDigest,
	readLedger,
} from '../../pipeline/writing/ledger'
import { ProductionTaskError } from '../../scheduler/chapter'
import { SpendBudgetError } from '../../usage/spend'
import { type ChapterInput, writingAgent } from './input'
import type { WorkerState } from './state'

/** Chapter context a ledger run needs beyond the script itself. */
export type LedgerContext = {
	language: string
	characterIds: readonly string[]
	paragraphs: readonly { id: string; text: string }[]
	previousNarrative?: ChapterInput['previousNarrative']
}

/**
 * One structured ledger run over a finished chapter script; shared by the
 * chapter close and the stale-handoff rebuild.
 */
async function runLedgerUpdate(
	state: WorkerState,
	chapterId: string,
	scenes: readonly CompiledScene[],
	script: string,
	inputShared: LedgerContext,
	signal: AbortSignal,
) {
	return prepareLedger(
		state.work.workId,
		chapterId,
		scenes,
		{
			language: inputShared.language,
			characterIds: inputShared.characterIds,
			...(inputShared.previousNarrative
				? { previous: inputShared.previousNarrative }
				: {}),
			script,
			source: inputShared.paragraphs
				.map(({ id, text }) => `${id}: ${text}`)
				.join('\n'),
		},
		writingAgent(state, state.models.organizer, 'write', signal),
	)
}

/**
 * Read the previous chapter's ledger for the continuity hand-off. The
 * digest in the ledger file is the published script the ledger reflects:
 * written by the stage step when the scene files are committed, or by a
 * rebuild. A ledger without one predates the digest and never matches,
 * exactly like one whose chapter was edited after publication — the
 * hand-off is rebuilt from the current script through the same
 * prepareLedger path instead of writing the next chapter from stale
 * continuity — or, when the chapter never wrote a ledger, nothing at all.
 * A degraded rebuild is a chapter failure, never a silent fallback:
 * continuity the writer was meant to see is not something the chapter may
 * go without unnoticed. Model errors pass through unchanged so the step
 * error mapping classifies them retryable; cancellation and budget errors
 * propagate as everywhere else.
 */
export async function ledgerHandoff(
	state: WorkerState,
	chapterId: string,
	scenes: readonly CompiledScene[],
	publishedScript: string,
	inputShared: LedgerContext,
	signal: AbortSignal,
): Promise<ContinuityLedger | undefined> {
	const ledger = await readLedger(state.project, chapterId)
	if (!ledger) return undefined
	if (ledger.scriptDigest === publishedScriptDigest(publishedScript))
		return ledger
	const result = await runLedgerUpdate(
		state,
		chapterId,
		scenes,
		formatScript(scenes.map(({ scene }) => scene)),
		inputShared,
		signal,
	)
	if (!('ledger' in result))
		throw new ProductionTaskError(
			result.status === 'policy_blocked' ? 'moderation' : 'final',
			result.status === 'policy_blocked'
				? '上一章剧本在发表后被修改，连续性台账重建被内容审核拦截。'
				: `上一章剧本在发表后被修改，连续性台账重建失败${result.reason ? `：${result.reason}` : '。'}`,
		)
	// Editor writes never touch the ledger file: the rebuilt hand-off must
	// land here — pinned to the published script it was derived from — or
	// the next read computes the same mismatch again.
	const rebuilt: ContinuityLedger = {
		...result.ledger,
		scriptDigest: publishedScriptDigest(publishedScript),
	}
	await state.project.write(projectFiles.ledger(chapterId), rebuilt)
	return rebuilt
}

/**
 * Close the ledger of a chapter that was just written or reviewed: the
 * increment runs over exactly the committed script. The digest is not
 * written here — staging rewrites the script into the published scene
 * files, so only the stage step can pin the ledger to the published form.
 * Degraded outcomes (policy block, escalation, model error) never fail the
 * chapter — the ledger simply is not written and the next chapter
 * continues without it; the caller flags the chapter for attention through
 * the returned boolean.
 */
export async function closeLedger(
	state: WorkerState,
	chapterId: string,
	scenes: readonly CompiledScene[],
	inputShared: ChapterInput,
	signal: AbortSignal,
) {
	try {
		const result = await runLedgerUpdate(
			state,
			chapterId,
			scenes,
			formatScript(scenes.map(({ scene }) => scene)),
			inputShared,
			signal,
		)
		return {
			clean: result.status === 'ok',
			ledger: 'ledger' in result ? result.ledger : undefined,
		}
	} catch (error) {
		let current: unknown = error
		while (current instanceof Error) {
			if (current instanceof SpendBudgetError) throw error
			current = current.cause
		}
		if (
			signal.aborted ||
			(error instanceof AgentRunError && error.kind === 'cancelled') ||
			(error instanceof Error && error.name === 'AbortError')
		)
			throw error
		if (
			(error instanceof AgentRunError && error.kind === 'model_error') ||
			error instanceof TextModelError
		) {
			// A ledger failure must never poison an otherwise finished chapter:
			// the ledger is a continuity aid, not a gate. The next chapter falls
			// back to no prior ledger, which the writer tolerates by design.
			return { clean: false }
		}
		throw error
	}
}
