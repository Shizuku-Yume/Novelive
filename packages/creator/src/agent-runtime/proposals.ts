import { randomUUID } from 'node:crypto'
import type { UserMessage } from '@earendil-works/pi-ai'
import type { Schema, Static } from '@earendil-works/pi-schema'
import { actionKindDisplayLabel } from '../domain/assets'
import type {
	ApproveProposalResult,
	DomainProject,
	ProposalRecord,
	ProposalTargetKind,
	RejectProposalResult,
} from '../domain/project'
import {
	type CrewTool,
	defineCrewTool,
	sanitizeCardText,
	type UiCard,
	type UiCardField,
} from './presentation'
import { persistAgentMessage, persistUiCard } from './session-store'

export interface ProposalToolConfig<TParameters extends Schema<unknown>> {
	name: string
	label: string
	description: string
	parameters: TParameters
	actionKind: string
	project: DomainProject
	workId: string
	sessionId: string
	buildProposal: (args: Static<TParameters>) =>
		| Promise<{
				targetKind: ProposalTargetKind
				targetId: string
				targetRevision: number
				title: string
				summary: string
				fields?: UiCardField[]
				payload: Record<string, unknown>
		  }>
		| {
				targetKind: ProposalTargetKind
				targetId: string
				targetRevision: number
				title: string
				summary: string
				fields?: UiCardField[]
				payload: Record<string, unknown>
		  }
	onProposalCreated?: (proposal: ProposalRecord, card: UiCard) => void
}

export interface ProposalToolDetails {
	proposalId: string
	actionKind: string
	title: string
	summary: string
	fields?: UiCardField[]
}

function readProposalTitle(proposal: ProposalRecord): string {
	const title = proposal.summary.title
	return typeof title === 'string' && title.length > 0
		? title
		: actionKindDisplayLabel(proposal.actionKind)
}

function buildPendingProposalCard(
	proposalId: string,
	title: string,
	summary: string,
	fields?: UiCardField[],
): UiCard {
	return {
		cardId: proposalId,
		kind: 'proposal',
		status: 'pending_confirm',
		title: sanitizeCardText(title),
		summary: sanitizeCardText(summary),
		...(fields
			? {
					fields: fields.map((f) => ({
						label: f.label,
						value: sanitizeCardText(f.value),
					})),
				}
			: {}),
		actions: [
			{
				id: 'approve',
				label: '确认执行',
				kind: 'primary',
				actionType: 'approve_proposal',
				payload: { proposalId },
			},
			{
				id: 'reject',
				label: '拒绝',
				kind: 'secondary',
				actionType: 'reject_proposal',
				payload: { proposalId },
			},
		],
	}
}

function maybeClearWaitingConfirm(
	project: DomainProject,
	workId: string,
	sessionId: string,
	now?: number,
): void {
	const remaining = project.store.listProposals(workId, {
		sessionId,
		status: 'pending',
	})
	if (remaining.length > 0) {
		return
	}
	const session = project.store.getSession(sessionId)
	if (session && session.status === 'waiting_confirm') {
		project.store.updateSessionStatus(sessionId, 'idle', {
			...(now !== undefined ? { now } : {}),
		})
	}
}

export function createProposalTool<TParameters extends Schema<unknown>>(
	config: ProposalToolConfig<TParameters>,
): CrewTool<TParameters, ProposalToolDetails> {
	return defineCrewTool<TParameters, ProposalToolDetails>({
		name: config.name,
		label: config.label,
		description: config.description,
		parameters: config.parameters,
		executionMode: 'sequential',
		replay: 'never',
		async execute(_toolCallId, params) {
			const built = await config.buildProposal(params)
			const proposalId = randomUUID()
			const card = buildPendingProposalCard(
				proposalId,
				built.title,
				built.summary,
				built.fields,
			)
			const cardEntry = persistUiCard(config.project, config.sessionId, card, {
				actor: 'assistant',
			})
			const proposal = config.project.store.createProposal({
				proposalId,
				workId: config.workId,
				sessionId: config.sessionId,
				entryId: cardEntry.entryId,
				actionKind: config.actionKind,
				status: 'pending',
				targetKind: built.targetKind,
				targetId: built.targetId,
				targetRevision: built.targetRevision,
				summary: {
					title: built.title,
					summary: built.summary,
					...(built.fields ? { fields: built.fields } : {}),
					payload: built.payload,
				},
			})
			config.project.store.updateSessionStatus(
				config.sessionId,
				'waiting_confirm',
			)
			config.onProposalCreated?.(proposal, card)

			return {
				content: [
					{
						type: 'text',
						text: `已提交确认卡「${built.title}」，等待创作者确认后再执行。`,
					},
				],
				details: {
					proposalId: proposal.proposalId,
					actionKind: config.actionKind,
					title: built.title,
					summary: built.summary,
					...(built.fields ? { fields: built.fields } : {}),
				},
				terminate: true,
			}
		},
		present(_args, result, context) {
			if (!result?.details) {
				return {
					kind: 'proposal',
					status: context.status === 'error' ? 'error' : 'running',
					title: config.label,
					summary:
						context.status === 'error'
							? `${config.label}生成确认提案失败。`
							: '正在整理待确认提案…',
				}
			}
			const details = result.details
			const card = buildPendingProposalCard(
				details.proposalId,
				details.title,
				details.summary,
				details.fields,
			)
			if (context.status === 'error') {
				return {
					...card,
					status: 'error',
					actions: undefined,
				}
			}
			return card
		},
	})
}

export async function approvePendingProposal<T>(
	project: DomainProject,
	proposalId: string,
	options: {
		execute: (proposal: ProposalRecord) => Promise<T> | T
		formatResultSummary?: (result: T, proposal: ProposalRecord) => string
		now?: number
	},
): Promise<ApproveProposalResult<T>> {
	const result = await project.store.approveProposal(
		proposalId,
		options.execute,
	)
	if (!result.ok) {
		return result
	}

	const title = readProposalTitle(result.proposal)
	const summary = options.formatResultSummary
		? options.formatResultSummary(result.result, result.proposal)
		: `已确认并执行「${title}」。`

	const approvedCard: UiCard = {
		cardId: result.proposal.proposalId,
		kind: 'proposal',
		status: 'approved',
		title: sanitizeCardText(title),
		summary: sanitizeCardText(summary),
	}
	persistUiCard(project, result.proposal.sessionId, approvedCard, {
		actor: 'user',
		...(options.now !== undefined ? { now: options.now } : {}),
	})

	const contextNote: UserMessage = {
		role: 'user',
		content: [
			{
				type: 'text',
				text: `[创作者已确认执行「${title}」]\n${summary}`,
			},
		],
		timestamp: options.now ?? Date.now(),
	}
	await persistAgentMessage(project, result.proposal.sessionId, contextNote, {
		actor: 'user',
		// 面向模型的上下文注记只留持久层；时间线展示创作者可读摘要。
		displaySummary: summary,
		...(options.now !== undefined ? { now: options.now } : {}),
	})

	maybeClearWaitingConfirm(
		project,
		result.proposal.workId,
		result.proposal.sessionId,
		options.now,
	)
	return result
}

export function rejectPendingProposal(
	project: DomainProject,
	proposalId: string,
	reason?: string,
	now?: number,
): RejectProposalResult {
	const result = project.store.rejectProposal(proposalId, now)
	if (!result.ok) {
		return result
	}

	const title = readProposalTitle(result.proposal)
	const summary = reason
		? `已拒绝「${title}」：${reason}`
		: `已拒绝「${title}」。`

	const rejectedCard: UiCard = {
		cardId: result.proposal.proposalId,
		kind: 'proposal',
		status: 'rejected',
		title: sanitizeCardText(title),
		summary: sanitizeCardText(summary),
	}
	persistUiCard(project, result.proposal.sessionId, rejectedCard, {
		actor: 'user',
		...(now !== undefined ? { now } : {}),
	})

	maybeClearWaitingConfirm(
		project,
		result.proposal.workId,
		result.proposal.sessionId,
		now,
	)
	return result
}

export function recordExecutedAction(
	project: DomainProject,
	input: {
		workId: string
		sessionId: string
		actionKind: string
		targetKind: ProposalTargetKind
		targetId: string
		targetRevision: number
		title: string
		summary: string
		change: NonNullable<UiCard['change']>
		now?: number
	},
): { proposal: ProposalRecord; card: UiCard } {
	return project.store.runInTransaction(() => {
		const proposalId = randomUUID()
		const card: UiCard = {
			cardId: proposalId,
			kind: 'proposal',
			status: 'success',
			title: sanitizeCardText(input.title),
			summary: sanitizeCardText(input.summary),
			change: input.change,
		}
		const cardEntry = persistUiCard(project, input.sessionId, card, {
			actor: 'assistant',
			...(input.now !== undefined ? { now: input.now } : {}),
		})
		const proposal = project.store.createProposal({
			proposalId,
			workId: input.workId,
			sessionId: input.sessionId,
			entryId: cardEntry.entryId,
			actionKind: input.actionKind,
			status: 'executed',
			targetKind: input.targetKind,
			targetId: input.targetId,
			targetRevision: input.targetRevision,
			summary: {
				title: input.title,
				summary: input.summary,
			},
			...(input.now !== undefined ? { now: input.now } : {}),
		})
		return { proposal, card }
	})
}
