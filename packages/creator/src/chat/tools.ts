import type { DatabaseSync } from 'node:sqlite'
import type { AgentTool } from '@earendil-works/pi-agent-core'
import {
	compile,
	obj,
	oneOf,
	opt,
	type Static,
	str,
} from '@earendil-works/pi-schema'
import {
	assetId,
	completeBiblePatchSchema,
	entityId,
	glossaryPatchSchema,
	sceneId,
} from '@novelive/format/model'
import type { Proposal, RewriteProposal } from '../contract'
import { proposalSchema } from '../contract'

const reason = str()
const schemas = {
	bible: obj({ volumeId: entityId, changes: completeBiblePatchSchema, reason }),
	glossary: obj({ volumeId: entityId, changes: glossaryPatchSchema, reason }),
	requirements: obj({ text: str(), reason }),
	rule: obj({
		scope: oneOf(['work', 'chapter'] as const),
		chapterId: opt(entityId),
		rule: str(),
		reason,
	}),
	rewriteScene: obj({
		chapterId: entityId,
		sceneId,
		instruction: str(),
		reason,
	}),
	redrawImage: obj({ assetId, instruction: opt(str()), reason }),
	redoChapter: obj({ chapterId: entityId, reason }),
	resynthesizeVolume: obj({ volumeId: entityId, reason }),
}
type Kind = keyof typeof schemas
type Input<K extends Kind> = Static<(typeof schemas)[K]>
export type ProposalIntent = { [K in Kind]: { kind: K } & Input<K> }[Kind]
export type PreparedProposal = Pick<
	Proposal,
	'payload' | 'prompt' | 'chapterIds'
>
/** Terminal state of a workflow started by an approved proposal. */
export type JobOutcome = {
	status: 'done' | 'failed' | 'cancelled'
	summary: string
}

/**
 * A long-running workflow started by approving a proposal. The chat service
 * awaits `watch` in the background and writes the outcome back into the session
 * as a `<job-result job="…" status="…">` user message that wakes the controller.
 */
export type ProposalJob = {
	jobId: string
	/** One-line creator-facing description of what was started. */
	summary: string
	watch(signal: AbortSignal): Promise<JobOutcome>
}

export type CommitApproval = (
	db: DatabaseSync,
	rewrite?: RewriteProposal,
) => void

export interface ProposalActions {
	/** Read-only: validate the target, compute impact, and stamp the current revision. */
	prepare(
		intent: ProposalIntent,
		signal: AbortSignal,
	): Promise<PreparedProposal>
	/**
	 * Check expectedRevision again at the domain write boundary; use proposal.id for idempotency.
	 * When the approval starts a long-running workflow (redoChapter, resynthesizeVolume),
	 * the returned `job` is tracked: its outcome is written back into the session.
	 */
	applyIfCurrent(
		proposal: Proposal,
		signal: AbortSignal,
		commitApproval?: CommitApproval,
	): Promise<
		| {
				status: 'applied'
				rewrite?: RewriteProposal
				job?: ProposalJob
		  }
		| { status: 'stale' }
		| { status: 'restricted'; reason: string }
	>
	recoverJob?(
		proposal: Proposal,
		startedAt: number,
		signal: AbortSignal,
	): Promise<JobOutcome | undefined>
}

const names: Record<Kind, string> = {
	bible: 'propose_bible_change',
	glossary: 'propose_glossary_change',
	requirements: 'propose_adaptation_notes',
	rule: 'propose_rule',
	rewriteScene: 'propose_rewrite_scene',
	redrawImage: 'propose_redraw_image',
	redoChapter: 'propose_redo_chapter',
	resynthesizeVolume: 'propose_resynthesize_volume',
}

/**
 * When to use / not use each proposal kind, written for the controller. These
 * descriptions are the only guidance the model gets about the proposal family,
 * so each names its target, its effect once approved, and its alternatives.
 */
const descriptions: Record<Kind, string> = {
	bible:
		'Propose changes to bible entries (characters, locations, terms) of one volume for the creator to review. Use when the bible itself is wrong or incomplete. Never claim that proposing applies a change.',
	glossary:
		'Propose changes to the translation glossary of one volume for the creator to review. Use for name/term spelling decisions. Never claim that proposing applies a change.',
	requirements:
		'Propose rewriting the work-level adaptation requirements (free-text direction given to every writing pass) for the creator to review. Use for durable style or adaptation instructions that should apply to the whole work. Never claim that proposing applies a change.',
	rule: 'Propose one standing rule (work-wide or for one chapter) for the creator to review. Rules constrain future writing, review and staging passes; use for durable preferences the creator stated or repeated corrections you observed. Prefer requirements when the instruction is about overall adaptation direction rather than a specific rule. Never claim that proposing applies a change.',
	rewriteScene:
		'Propose rewriting exactly one scene of one chapter with an instruction, for the creator to review. Use for localized text changes; the creator reviews the rewrite as a diff before it is applied. Never claim that proposing applies a change.',
	redrawImage:
		'Propose redrawing one image asset, optionally with an instruction, for the creator to review. Use when a drawn asset is wrong or the creator asks for a visual change. Never claim that proposing applies a change.',
	redoChapter:
		'Propose redoing one chapter end to end (writing, review, staging, drawing) for the creator to review. The chapter re-enters the production queue once approved. Use only when a scene-scoped rewrite cannot fix the problem. Never claim that proposing applies a change.',
	resynthesizeVolume:
		'Propose re-running preview and synthesis for one volume for the creator to review. Use when the source text or adaptation direction changed so much that the volume bible and previews must be rebuilt. Never claim that proposing applies a change.',
}
const proposalCheck = compile(proposalSchema)
export function checkProposal(proposal: Proposal, kind: Kind) {
	if (
		!proposalCheck.check(proposal) ||
		proposal.payload.kind !== kind ||
		(proposal.payload.kind === 'rewriteScene' &&
			proposal.payload.request.workId !== proposal.workId)
	)
		throw new Error('无效的提议快照')
}

export function toolText(text: string) {
	return { content: [{ type: 'text' as const, text }], details: undefined }
}

export function proposalTools(
	register: (toolCallId: string, intent: ProposalIntent) => Promise<Proposal>,
) {
	function tool<K extends Kind>(kind: K): AgentTool<(typeof schemas)[K]> {
		const name = names[kind]
		return {
			name,
			label: name,
			description: descriptions[kind],
			parameters: schemas[kind],
			constrainedSampling: { type: 'json_schema', strict: 'prefer' },
			async execute(toolCallId, args) {
				const proposal = await register(toolCallId, {
					...(args as object),
					kind,
				} as ProposalIntent)
				return toolText(
					`Proposal ${proposal.id} is awaiting the creator's decision.`,
				)
			},
		}
	}
	return (Object.keys(schemas) as Kind[]).map(tool)
}
