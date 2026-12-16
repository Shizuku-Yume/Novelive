export type {
	RunBudget,
	SpendModelBilling,
	SpendQuoteOptions,
} from '../infra/usage'
export {
	isResponsesTerminal,
	quoteSpend,
	requestedOutputTokens,
	SpendBudgetError,
} from '../infra/usage'
export {
	chapterImageBudget,
	noteReplayedImage,
	settledChapterImageBudget,
} from './spend-ledger'

import type { DatabaseSync } from 'node:sqlite'
import {
	cap,
	object,
	observeUsage,
	quoteSpend,
	type RunBudget,
	SpendBudgetError,
	type SpendGuard,
	softTokenLimit,
	totalUsage,
} from '../infra/usage'
import {
	includeLegacyReservations,
	liveImageSpend,
	returnedImageCount,
	spendLedger,
	spendRunId,
	trackImageSpend,
	waitForSettlement,
} from './spend-ledger'

function definiteRejection(status: number) {
	return status >= 400 && status < 500 && status !== 408 && status !== 409
}

export function projectSpend(
	database: DatabaseSync,
	budget: RunBudget,
): SpendGuard {
	const runId = spendRunId(budget)
	const stopped = budget.stopped
	return async (request, send) => {
		const tokenCap = cap(budget.tokens, 'tokens')
		const imageCap = cap(budget.images, 'images')
		const softLimit = softTokenLimit(tokenCap, budget.softFraction)
		const quote = await quoteSpend(request, budget)
		const { tokens, images } = quote
		request.signal.throwIfAborted()
		spendLedger(database)
		const includeLegacy = includeLegacyReservations(
			database,
			runId,
			budget.usageCsv,
		)
		const reserve = database.prepare(`
			INSERT INTO spend_reservation (tokens, images, run_id)
			SELECT ?, ?, ? FROM (
				SELECT COALESCE(SUM(COALESCE(actual_tokens, tokens)), 0) AS used_tokens,
					COALESCE(SUM(COALESCE(actual_images, images)), 0) AS used_images
				FROM spend_reservation
				WHERE (? IS NULL OR run_id = ? OR (? AND run_id IS NULL))
			)
			WHERE used_tokens + ? <= ? AND used_images + ? <= ?
			RETURNING id
		`)
		const admit = () => {
			if (stopped?.()) throw new SpendBudgetError('本次运行已停止接受新请求')
			return reserve.get(
				tokens,
				images,
				runId,
				runId,
				runId,
				Number(includeLegacy),
				tokens,
				softLimit,
				images,
				imageCap,
			) as { id: number } | undefined
		}
		let row = admit()
		while (!row) {
			const live = images
				? Array.from(
						liveImageSpend.get(database.location() ?? database) ?? [],
					).filter(
						([, entry]) =>
							!runId ||
							entry.runId === runId ||
							(includeLegacy && entry.runId === null),
					)
				: []
			const fitsWithoutLive =
				live.length &&
				database
					.prepare(`
					SELECT COUNT(*) FROM spend_reservation
					WHERE (? IS NULL OR run_id = ? OR (? AND run_id IS NULL))
						AND id NOT IN (SELECT value FROM json_each(?))
					HAVING COALESCE(SUM(COALESCE(actual_tokens, tokens)), 0) + ? <= ?
						AND COALESCE(SUM(COALESCE(actual_images, images)), 0) + ? <= ?
				`)
					.get(
						runId,
						runId,
						Number(includeLegacy),
						JSON.stringify(live.map(([id]) => id)),
						tokens,
						softLimit,
						images,
						imageCap,
					)
			if (!fitsWithoutLive)
				throw new SpendBudgetError(
					`超出工程预算（软停止线 ${softLimit} tokens；硬上限 ${tokenCap} tokens / ${imageCap} 张图，含未核销预留）`,
				)
			await waitForSettlement(
				live.map(([, entry]) => entry),
				request.signal,
			)
			row = admit()
		}
		const { id } = row
		using _live = images ? trackImageSpend(database, id, runId) : undefined
		const settle = (
			actualTokens: number | null,
			actualImages: number | null,
		) => {
			database
				.prepare(`
				UPDATE spend_reservation SET actual_tokens = ?, actual_images = ?
				WHERE id = ?
			`)
				.run(actualTokens, actualImages, id)
		}
		let settledTokens: number | undefined
		const settleText = (actual: number) => {
			if (settledTokens === actual) return
			settle(actual, 0)
			settledTokens = actual
		}
		let response = await send(
			new Request(request, { redirect: 'error' }),
			quote,
		)
		const type = response.headers.get('content-type') ?? ''
		if (
			definiteRejection(response.status) &&
			!type.includes('text/event-stream')
		) {
			// The rejection body must be readable to know whether usage was
			// billed; a read failure propagates instead of leaving the
			// reservation unsettled.
			const completedBody = await response.clone().text()
			let body: Record<string, unknown> = {}
			try {
				body = object(JSON.parse(completedBody))
			} catch (error) {
				// A complete rejection can have an empty or plain-text body;
				// only that known shape means "no reported usage".
				if (!(error instanceof SyntaxError)) throw error
			}
			const actual =
				body.usage == null || object(body.usage).total_tokens === 0
					? 0
					: totalUsage(body.usage)
			if (images) settle(actual ?? null, returnedImageCount(body) ?? 0)
			else if (actual !== undefined) settleText(actual)
		} else if (images && !response.ok) return response
		else if (!images && type.includes('text/event-stream'))
			response = observeUsage(response, settleText)
		else if (type.includes('json')) {
			let body: Record<string, unknown> | undefined
			try {
				body = object(await response.clone().json())
			} catch (error) {
				// The clone parse is observability, not consumption: on a corrupt
				// success body the caller's own parse of the original response
				// raises the error, so settlement is skipped (the reservation
				// stays at its reserved count) instead of the guard pre-empting
				// the consumer's error with a misclassified fetch failure.
				// Non-parse read failures propagate.
				if (!(error instanceof SyntaxError)) throw error
			}
			if (body !== undefined) {
				if (images) {
					if (Array.isArray(body.data)) {
						const tokens = totalUsage(body.usage)
						const count = returnedImageCount(body)
						settle(tokens ?? null, count ?? null)
					}
				} else {
					const actual = totalUsage(body.usage)
					if (actual !== undefined) settleText(actual)
				}
			}
		}
		return response
	}
}
