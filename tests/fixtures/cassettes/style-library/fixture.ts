import type { TextConnection } from '../../../../packages/creator/src/models/text'
import type { Dimensions } from '../../../../packages/creator/src/pipeline/art/check'
import type { RenderImage } from '../../../../packages/creator/src/pipeline/art/production'
import { createReplayFetch } from '../../../../packages/creator/src/replay'
import { scriptedDescription } from './provider'

/**
 * Shared fixture constants for the style-library cassette.
 */
export const directory = 'tests/fixtures/cassettes/style-library'

export const connection: TextConnection = {
	format: 'openai-completions',
	model: 'offline-style-visual',
	contextWindow: 100_000,
	baseUrl: 'https://relay.invalid/v1',
	compat: 'auto',
	apiKey: 'offline-placeholder',
}

/** Basic 4-image upload set: heroine (clean), hero (clean), rival (convert), ink (mono). */
export const referenceKeys = ['heroine', 'hero', 'rival', 'ink'] as const

/** Extended 8-image upload set covering clean sprites, convertible sprites/cgs, scenes, and mono. */
export const runnerReferenceKeys = [
	'heroine',
	'hero',
	'rival',
	'ink',
	'classroom',
	'park',
	'festival',
	'rooftop',
] as const

/** Image-endpoint model id used by the scripted renderer. */
export const imageModel = 'offline-style-image'

export type RenderCall = {
	prompt: string
	refs: Buffer[]
	size: Dimensions
	transparent: boolean
}

export function renderFor(options: {
	calls: RenderCall[]
	fetch: typeof globalThis.fetch
	failOn?: readonly number[]
	holdAt?: number
	onHoldEntered?: () => void
	holdRelease?: Promise<void>
	signal?: AbortSignal
}): RenderImage {
	return async (prompt, refs, size, transparent) => {
		const index = options.calls.length
		options.calls.push({
			prompt,
			refs: refs.map((ref) => Buffer.from(ref)),
			size: { ...size },
			transparent,
		})
		if (index === options.holdAt && options.holdRelease) {
			options.onHoldEntered?.()
			const signal = options.signal
			const aborted = Promise.withResolvers<true>()
			const onAbort = () => aborted.resolve(true)
			if (signal?.aborted) aborted.resolve(true)
			else signal?.addEventListener('abort', onAbort, { once: true })
			const outcome = await Promise.race([
				options.holdRelease.then(() => 'released' as const),
				aborted.promise.then(() => 'aborted' as const),
			])
			signal?.removeEventListener('abort', onAbort)
			if (outcome === 'aborted') {
				return {
					error: {
						code: 'cancelled' as const,
						message: '图片测试已取消。',
					},
				}
			}
		}
		if (options.failOn?.includes(index)) {
			return {
				error: {
					code: 'network' as const,
					message: '图片服务暂时不可用（脚本化失败）',
				},
			}
		}
		const response = await options.fetch(`${connection.baseUrl}/images/edits`, {
			method: 'POST',
			headers: { 'content-type': 'application/json' },
			body: JSON.stringify({
				model: imageModel,
				prompt,
				size: `${size.width}x${size.height}`,
				...(transparent
					? { background: 'transparent', output_format: 'png' }
					: {}),
				image: refs.map(
					(ref) => `data:image/png;base64,${ref.toString('base64')}`,
				),
			}),
		})
		if (!response.ok) {
			return {
				error: {
					code: 'unknown' as never,
					message: `图片生成失败：HTTP ${response.status}`,
				},
			}
		}
		const payload = (await response.json()) as {
			data?: { b64_json?: string }[]
		}
		const b64 = payload.data?.[0]?.b64_json
		if (!b64) {
			return {
				error: {
					code: 'unknown' as never,
					message: '图片生成失败：空响应',
				},
			}
		}
		return { bytes: Buffer.from(b64, 'base64') }
	}
}

export function strictImageFetch(): typeof globalThis.fetch {
	return createReplayFetch({ mode: 'strict', directory })
}

/** Shared constants for e2e replay. */
export const e2eUserDescription = '色彩鲜艳，线条干净，饱和度高。'

export const e2eEditedPainting =
	'赛璐璐平涂为主，色块边界硬，饱和度极高且肤色偏暖粉橙，暗部压到明度三成左右。'

export function formatDescriptionWire(items: {
	painting: string
	avoid: readonly string[]
}): string {
	return `画法：${items.painting}\n不要：${items.avoid.join('；')}。`
}

export const e2eGeneratedDescription =
	formatDescriptionWire(scriptedDescription)

export const e2eEditedGeneratedDescription = formatDescriptionWire({
	painting: e2eEditedPainting,
	avoid: scriptedDescription.avoid,
})

export const e2eTrialInputPrompt = '少女站在走廊里'
