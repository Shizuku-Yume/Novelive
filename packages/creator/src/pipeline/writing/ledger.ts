import { createHash } from 'node:crypto'
import { arr, obj, str } from '@earendil-works/pi-schema'
import {
	type ContinuityLedger,
	formatVersion,
	type LedgerNarrative,
	projectFiles,
} from '@novelive/format/model'
import type { CompiledScene } from '@novelive/format/script'
import {
	type AgentContext,
	type AgentSpec,
	runStructured,
} from '../../agent/index.js'
import { loadPrompt } from '../../agent/prompts.js'
import {
	deriveStageState,
	emptyLedgerNarrative,
	mergeLedgerNarrative,
} from '../../context/index.js'
import type { Project } from '../../project/index.js'
import { existing } from '../../synthesis/patch/index.js'

/**
 * The published chapter script as production input assembly reads it: the
 * scene file contents in `chapter.sceneIds` order, newline-joined. Both
 * sides of the ledger digest — the stage step that commits the scene files
 * and the input assembly that verifies them — assemble through this one
 * rule so the comparison agrees by construction.
 */
export function assemblePublishedScript(sceneTexts: readonly string[]): string {
	return sceneTexts.join('\n')
}

/** sha256 of the published chapter script a ledger is derived from. */
export function publishedScriptDigest(publishedScript: string): string {
	return createHash('sha256').update(publishedScript).digest('hex')
}

/**
 * Chapter-end continuity ledger update (spec §4.3): the stage state is derived
 * deterministically from the compiled script; the narrative increment — who
 * learned what, injuries, open threads — is one small structured kernel run.
 * The ledger replaces the old "previous chapter ending" hand-off: chapter N+1
 * reads the ledger file written here, never a re-derivation.
 */

const incrementSchema = obj({
	facts: arr(obj({ characterId: str(), chapterId: str(), fact: str() })),
	injuries: arr(obj({ characterId: str(), description: str() })),
	openThreads: arr(str()),
})
type LedgerIncrement = {
	facts: { characterId: string; chapterId: string; fact: string }[]
	injuries: { characterId: string; description: string }[]
	openThreads: string[]
}

export type LedgerInput = {
	language: string
	chapterId: string
	/** Character ids the model may reference (bible cast). */
	characterIds: readonly string[]
	/** Narrative ledger before this chapter; absent for the first chapter. */
	previous?: LedgerNarrative
	/** Compiled script text of the finished chapter (the adaptation as written). */
	script: string
	/** Source paragraphs of the chapter, `pNNNN: text` lines. */
	source: string
}

const ledgerPrompt = loadPrompt('ledger.update')

const ledgerSpec: Omit<AgentSpec<LedgerInput, LedgerIncrement>, 'scope'> = {
	prompt: ledgerPrompt.ref,
	role: 'fast',
	finishTool: {
		name: 'submit_ledger',
		description:
			'Submit the continuity delta this chapter established: new facts, current injuries, and open threads. Empty arrays are correct when nothing changed.',
	},
	system: (input) => [
		{ title: 'role', body: ledgerPrompt.render({ language: input.language }) },
	],
	context: (input) => [
		{
			type: 'text',
			text: [
				`Known character ids: ${input.characterIds.join(', ') || '(none)'}`,
				input.previous &&
				(input.previous.facts.length ||
					input.previous.injuries.length ||
					input.previous.openThreads.length)
					? `Continuity ledger before this chapter:\n${JSON.stringify(input.previous)}`
					: 'There is no prior continuity ledger; this is the first chapter.',
				`Chapter ${input.chapterId} adaptation script:\n${input.script}`,
				`Chapter ${input.chapterId} source text:\n${input.source}`,
			].join('\n\n'),
		},
	],
	task: (input) =>
		`Produce the continuity delta for chapter ${input.chapterId} and submit it through the submit_ledger tool.`,
	tools: [],
	output: incrementSchema,
	verifierVersion: '1',
	verify: (output, input) => {
		const known = new Set(input.characterIds)
		const rejected: { item: unknown; pointer: string; reason: string }[] = []
		const facts: LedgerIncrement['facts'] = []
		for (const [index, fact] of output.facts.entries()) {
			if (!known.has(fact.characterId)) {
				rejected.push({
					item: fact,
					pointer: `/facts/${index}`,
					reason: `unknown characterId ${fact.characterId}; use only the supplied character ids`,
				})
				continue
			}
			facts.push(fact)
		}
		const injuries: LedgerIncrement['injuries'] = []
		for (const [index, injury] of output.injuries.entries()) {
			if (!known.has(injury.characterId)) {
				rejected.push({
					item: injury,
					pointer: `/injuries/${index}`,
					reason: `unknown characterId ${injury.characterId}; use only the supplied character ids`,
				})
				continue
			}
			injuries.push(injury)
		}
		return {
			accepted: { facts, injuries, openThreads: output.openThreads },
			rejected,
		}
	},
	budget: { turns: 2, softAt: 1 },
	onExhausted: 'finalize',
}

export type LedgerUpdate =
	| { status: 'ok' | 'partial'; ledger: ContinuityLedger; runId: string }
	| { status: 'policy_blocked' | 'escalated'; runId: string; reason?: string }

/**
 * Prepare the chapter-end ledger. The narrative accumulates across chapters:
 * the increment this run produces merges onto the previous chapter's ledger
 * (passed in by the caller, which already resolved the chain), so every
 * chapter's ledger file carries the full continuity state at its end. The
 * stage half always comes from the compiled script deterministically — even
 * when the narrative run degrades, the stage state is exact.
 */
export async function prepareLedger(
	workId: string,
	chapterId: string,
	scenes: readonly CompiledScene[],
	input: Omit<LedgerInput, 'chapterId'>,
	ctx: AgentContext,
): Promise<LedgerUpdate> {
	const result = await runStructured(
		{
			...ledgerSpec,
			scope: {
				workId,
				stage: 'write',
				chapterId,
				key: `ledger:${chapterId}`,
			},
		},
		{ ...input, chapterId },
		ctx,
	)
	if (result.status === 'policy_blocked')
		return { status: 'policy_blocked', runId: result.runId }
	if (result.status === 'escalated')
		return { status: 'escalated', runId: result.runId, reason: result.reason }
	const stage = deriveStageState(scenes)
	const base = input.previous ?? emptyLedgerNarrative()
	// A partial run still carries whatever passed verification; merging it is
	// correct — the caller flags the chapter for attention separately.
	const increment: Partial<LedgerNarrative> = result.value
	const narrative = mergeLedgerNarrative(base, increment)
	const ledger: ContinuityLedger = {
		formatVersion,
		chapterId,
		stage,
		narrative,
	}
	return {
		status: result.status === 'ok' ? 'ok' : 'partial',
		ledger,
		runId: result.runId,
	}
}

/** Read the ledger a previous chapter closed with, when it exists. */
export async function readLedger(
	project: Project,
	chapterId: string,
): Promise<ContinuityLedger | undefined> {
	return existing(() => project.read(projectFiles.ledger(chapterId)))
}
