import type {
	DecisionRef,
	DecisionSelection,
	GatePart,
} from '@novelive/creator/contract'
import { call } from './api'

export type Approval = {
	selection?: DecisionSelection
	part?: GatePart
	candidateId?: string
}

export async function readApproval(
	ref: DecisionRef,
	keep: string,
	skip: string,
): Promise<Approval> {
	const { workId, itemId, partId, decisionKind, resultRevision, target } = ref
	if (decisionKind === 'outline') {
		const { draft, baseRevisions } = await call('workflow.outline.get', {
			workId,
		})
		return { selection: draft ?? { baseRevisions } }
	}
	const canvas = await call('canvas.get', { workId, itemId, partId })
	const part = canvas.activePart
	if (
		part?.status !== 'ready' ||
		part.proposalId !== ref.proposalId ||
		part.resultRevision !== resultRevision
	)
		return {}
	if (decisionKind === 'playtest')
		return {
			selection: part.publicationId
				? { publicationId: part.publicationId }
				: undefined,
		}
	const screening = decisionKind === 'screen_illustrations'
	const { draft } = await call('crew.draft.get', {
		workId,
		kind: 'review',
		partId,
		ownerId: screening ? 'illustrations' : target.id,
		baseRevision: screening ? resultRevision : target.revision,
	})
	if (screening && canvas.illustrations) {
		const saved = new Map(
			draft?.content.illustrations?.map((row) => [row.illustrationId, row]),
		)
		return {
			selection: {
				illustrations: canvas.illustrations.map((row) => {
					const edit = saved.get(row.illustrationId)
					const selected = edit?.selected ?? row.keep
					return {
						illustrationId: row.illustrationId,
						keep: selected,
						category: edit?.category ?? row.category,
						note: edit?.note ?? row.note,
						use: selected ? keep : skip,
					}
				}),
			},
		}
	}
	return {
		part,
		candidateId:
			draft?.content.visual?.candidateId ??
			ref.selectedCandidateId ??
			part.candidates.at(-1)?.candidateId,
	}
}
