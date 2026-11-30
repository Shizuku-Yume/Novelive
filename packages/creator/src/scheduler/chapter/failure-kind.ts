import { AgentRunError } from '../../agent/index.js'
import type { IssueKind } from '../../contract/errors'
import { issueKinds } from '../../contract/errors'
import { TextModelError } from '../../models/text'
import { SpendBudgetError } from '../../usage/spend'
import { ProductionTaskError } from './types'

export const budgetRefusal = (error: Error) =>
	error instanceof SpendBudgetError || error.cause instanceof SpendBudgetError

/** Classify a step/task failure into the creator-facing issue kind. */
export function failureKind(error: Error): IssueKind {
	if (budgetRefusal(error)) return 'budget_paused'
	if (error instanceof ProductionTaskError) {
		if (error.kind === 'moderation') return 'moderation'
		if (error.kind === 'reasoning_limit') return 'reasoning_limit'
		if (error.code) return error.code
	}
	// Production steps mostly rethrow the model error bare; kernel runs wrap it
	// in an AgentRunError that carries the same provider classification on
	// `code`. Every text model error code is already an issue kind;
	// command-transport codes (unsupported/stale_revision/creator_down) and
	// anything else collapse to unknown.
	if (
		(error instanceof TextModelError || error instanceof AgentRunError) &&
		error.code !== undefined
	)
		return issueKindOf(error.code) ?? 'unknown'
	if ('code' in error) return issueKindOf(error.code) ?? 'unknown'
	return 'unknown'
}

/** Narrow a persisted metadata value to an issue kind. */
export function issueKindOf(value: unknown): IssueKind | undefined {
	return typeof value === 'string' &&
		(issueKinds as readonly string[]).includes(value)
		? (value as IssueKind)
		: undefined
}
