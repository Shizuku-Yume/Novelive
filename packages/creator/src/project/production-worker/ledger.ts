import type { CompiledScene } from '@novelive/format/script'
import { formatScript } from '@novelive/format/script'
import { AgentRunError } from '../../agent/index.js'
import { TextModelError } from '../../models/text'
import { prepareLedger } from '../../pipeline/writing/ledger'
import { SpendBudgetError } from '../../usage/spend'
import { type ChapterInput, writingAgent } from './input'
import type { WorkerState } from './state'

/**
 * Chapter-end continuity ledger (spec §4.3): the stage state is derived
 * from the compiled script and the narrative increment is one small
 * structured kernel run. Degraded outcomes (policy block, escalation,
 * model error) never fail the chapter — the ledger simply is not written
 * and the next chapter continues without it; the caller flags the chapter
 * for attention through the returned boolean.
 */
export async function closeLedger(
	state: WorkerState,
	chapterId: string,
	scenes: readonly CompiledScene[],
	inputShared: ChapterInput,
	signal: AbortSignal,
) {
	try {
		const result = await prepareLedger(
			state.work.workId,
			chapterId,
			scenes,
			{
				language: inputShared.language,
				characterIds: inputShared.characterIds,
				...(inputShared.previousNarrative
					? { previous: inputShared.previousNarrative }
					: {}),
				script: formatScript(scenes.map(({ scene }) => scene)),
				source: inputShared.paragraphs
					.map(({ id, text }) => `${id}: ${text}`)
					.join('\n'),
			},
			writingAgent(state, state.models.organizer, 'write', signal),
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
