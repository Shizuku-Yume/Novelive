import type {
	SessionDeltaEvent,
	SessionEntryDto,
} from '@novelive/creator/contract'

type Card = NonNullable<SessionEntryDto['card']>
type Delta = SessionDeltaEvent['payload']
type Recovery = NonNullable<Delta['recovery']>
export type LiveActivity = {
	thinkingDurationMs?: number
	card?: Card
	recovery?: Recovery
}

export function advanceActivity(
	previous: LiveActivity,
	event: Delta,
): LiveActivity {
	if (event.status === 'error' || event.status === 'interrupted') return {}
	if (event.done || (event.status && event.status !== 'running'))
		return previous.recovery?.state === 'recovered'
			? { recovery: previous.recovery }
			: {}
	if (
		event.status === 'running' &&
		!event.recovery &&
		previous.recovery?.state === 'recovered'
	)
		return {}
	if (event.recovery?.state === 'retrying') return { recovery: event.recovery }
	if (event.recovery) return { ...previous, recovery: event.recovery }
	const recovery = previous.recovery
	const card = event.cards?.at(-1)
	if (card) return card.status === 'running' ? { card, recovery } : { recovery }
	if (event.entrySeq) return { recovery }
	if (event.thinkingDurationMs !== undefined)
		return { thinkingDurationMs: event.thinkingDurationMs, recovery }
	return previous
}

// Pi publishes the cards in completion order but stores parallel results in
// call order. Reconcile within the assistant turn, never by adjacent index.
export function activityCompanions(entries: SessionEntryDto[]) {
	const hidden = new Set<string>()
	const changes = new Map<string, Card>()
	let batch: SessionEntryDto[] = []
	function finish() {
		const cards = batch.filter((e) => e.card && e.actor === 'tool')
		const tools = batch.filter((e) => e.messageRole === 'toolResult')
		let errors = cards.filter((e) => e.card?.error).length
		const results = tools.flatMap((e) => (e.activity ? [e.activity] : []))
		for (const entry of tools) {
			if (entry.isError && errors > 0) {
				hidden.add(entry.entryId)
				errors--
			}
		}
		for (const { entryId, card } of cards) {
			if (
				!card ||
				card.error ||
				card.status === 'error' ||
				card.change ||
				card.fields?.some((f) => f.citation)
			)
				continue
			if (
				results.some((r) => r.cardKind === card.kind) &&
				(card.kind === 'sync_notice' || card.kind === 'tool_result')
			)
				hidden.add(entryId)
		}
		for (const entry of batch) {
			const card = entry.card
			if (
				card?.kind === 'proposal' &&
				card.cardId &&
				card.status === 'success' &&
				card.change &&
				results.some((r) => r.proposalId === card.cardId)
			) {
				changes.set(card.cardId, card)
				hidden.add(entry.entryId)
			}
		}
		for (const { entryId, activity } of tools) {
			if (!activity) continue
			// These outcomes already have their own decision, receipt or review.
			if (
				activity.proposalId &&
				!changes.has(activity.proposalId) &&
				batch.some(
					(e) =>
						e.card?.kind === 'proposal' &&
						e.card.cardId === activity.proposalId &&
						e.actor === 'assistant' &&
						!e.card.error,
				)
			)
				hidden.add(entryId)
			// 图已经摆在卡片里，不再补一行“画好了”。
			if (
				activity.cardKind === 'asset_preview' &&
				batch.some((e) => e.card?.candidateIds?.length)
			)
				hidden.add(entryId)
			if (
				activity.cardKind === 'review' &&
				batch.some((e) => e.card?.kind === 'review' && !e.card.error)
			)
				hidden.add(entryId)
		}
		batch = []
	}
	for (const entry of entries) {
		if (
			entry.kind === 'message' ||
			entry.kind === 'compaction' ||
			(batch.length && batch[0].executionId !== entry.executionId)
		)
			finish()
		if (entry.kind !== 'message' && entry.kind !== 'compaction')
			batch.push(entry)
	}
	finish()
	return { hidden, changes }
}
