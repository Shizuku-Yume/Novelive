import { APIError } from 'openai'
import type { ImagesResponse } from 'openai/resources/images.mjs'
import { providerDiagnostics } from '../../infra/provider-diagnostics'
import {
	formatRecoveryTime,
	recoveryTime,
	retryAfterMs,
} from '../../infra/retry-after'

export type ImagePause = Readonly<{
	reason: 'quota' | 'rate_limit'
	message: string
	retryAt?: number
	statusCode?: number
	details: Record<string, string | number>
}>

export class ImagePaused extends Error {
	constructor(readonly pause: ImagePause) {
		super(pause.message)
	}
}

function matches(error: APIError, pattern: RegExp) {
	return pattern.test(error.code ?? '') || pattern.test(error.type ?? '')
}

export function isImageQueueTimeout(error: unknown) {
	return (
		error instanceof APIError &&
		[400, 429, 503].includes(error.status ?? 0) &&
		matches(error, /^concurrency_queue_(?:timeout|full)$/i)
	)
}

// Seedream 可以用 HTTP 200 返回逐项拒绝。只要有一张可交付，就不能重发整批。
export function seedreamRefusal(body: ImagesResponse, headers: Headers) {
	const items = body.data
	if (!items || items.some((item) => item?.b64_json || item?.url)) return
	let queue: APIError | undefined
	let other: APIError | undefined
	let incomplete = false
	for (const item of items) {
		const error =
			item && typeof item === 'object' && 'error' in item && item.error
		if (!error || typeof error !== 'object') {
			incomplete = true
			continue
		}
		const message =
			'message' in error && typeof error.message === 'string'
				? error.message
				: undefined
		const refusal = new APIError(400, error, message, headers)
		if (isImageQueueTimeout(refusal)) queue ??= refusal
		else if (quota(refusal)) return refusal
		else other ??= refusal
	}
	// 只有逐项都明确未受理，才可以按排队超时重发。
	return other ?? (incomplete ? undefined : queue)
}

/** undefined 表示不在请求中等长时间恢复。 */
export function imageRetryDelay(
	error: unknown,
	refusals: number,
	initial = 5000,
) {
	if (!(error instanceof APIError)) return
	const after = retryAfterMs(error.headers)
	if (recoveryTime(after)) return
	return after || (isImageQueueTimeout(error) ? 500 : initial) * 3 ** refusals
}

function quota(error: APIError) {
	if (error.status === 402) return true
	if (![400, 403, 429, 503].includes(error.status ?? 0)) return false
	if (/^rate_limit(?:_error|_exceeded)?$/i.test(error.code ?? '')) return false
	if (
		matches(
			error,
			/^(?:account_pool_quota_exhausted|usage_limit_reached|insufficient_(?:balance|quota|funds|credits?)|(?:quota|credits?)_(?:exhausted|exceeded)|billing_.+|payment_required)$/i,
		)
	)
		return true
	// 老接入只给错误文案；不要用它覆盖供应商明确的限流、排队等分类。
	return (
		[error.code, error.type].every(
			(value) =>
				!value ||
				/^(?:invalid_request_error|api_error|server_error|error)$/i.test(value),
		) &&
		/insufficient[_ -]?(?:balance|quota|funds|credits?)|exceeded your current quota|billing[_ -]?hard[_ -]?limit|usage limit (?:has been )?reached|余额不足|额度不足/i.test(
			error.message,
		)
	)
}

function resetTime(error: APIError) {
	const now = Date.now()
	const after = retryAfterMs(error.headers)
	const body = error.error as
		| { resets_at?: unknown; resets_in_seconds?: unknown }
		| undefined
	const absolute = body?.resets_at
	const relative = body?.resets_in_seconds
	for (const time of [
		after ? now + after : 0,
		typeof absolute === 'number' ? absolute * 1000 : 0,
		typeof relative === 'number' ? now + relative * 1000 : 0,
	]) {
		if (time > now && Number.isFinite(new Date(time).getTime())) return time
	}
}

export function quotaMessage(error: APIError) {
	if (!quota(error) || isImageQueueTimeout(error)) return
	const retryAt = resetTime(error)
	if (!retryAt)
		return {
			message:
				'图片余额或额度不足，供应商没有提供恢复时间。请检查账户后继续，或换一个图片模型。',
		}
	const recovery = formatRecoveryTime(retryAt)
	return {
		retryAt,
		message:
			error.status === 429
				? `图片模型的额度用完了，供应商要求等到 ${recovery} 再用。换一个图片模型就能接着画。`
				: `图片额度用完了，约 ${recovery} 恢复。到时重试，或换一个图片模型接着画。`,
	}
}

export function imageDiagnostics(
	error: APIError,
	config: { apiKey: string; baseUrl: string },
) {
	return providerDiagnostics(
		{
			providerCode: error.code,
			providerType: error.type,
			providerMessage: (error.error as { message?: unknown } | undefined)
				?.message,
		},
		config,
	)
}
