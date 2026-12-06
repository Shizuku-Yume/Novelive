import type { TextConnection } from '../../../../packages/creator/src/models/text'
import type { Dimensions } from '../../../../packages/creator/src/pipeline/art/check'
import type { RenderImage } from '../../../../packages/creator/src/pipeline/art/production'
import { createReplayFetch } from '../../../../packages/creator/src/replay'

/**
 * Shared fixture constants for the style-library cassette: replay directory,
 * offline connection and the reference keys the author responder scripts
 * classifications for. Everything here is synthetic — no provider bytes,
 * no real images (see images.ts).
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

/**
 * Uploaded references in upload order. `heroine`/`hero`/`rival` are color
 * sprite material; `ink` is a mono line-art image the scripted vision model
 * marks `colorMode: 'mono'` — mono must never become a style reference.
 */
export const referenceKeys = ['heroine', 'hero', 'rival', 'ink'] as const

/**
 * Extended upload set for the runner orchestration tests: scene and cg
 * originals join the four sprites so every sample slot type (sprite/scene/
 * cg) has usable originals — the full ten-slot sample plan runs end to end.
 * The scripted vision model has classifications for every key.
 */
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

/** Image-endpoint model id used by the scripted sample/trial renderer. */
export const imageModel = 'offline-style-image'

/**
 * Recorded invocation of the scripted render handle: the prompt, the exact
 * reference bytes handed to the image model (tests hash-compare them against
 * uploaded reference bytes to assert which images were picked), the requested
 * size and the transparent flag.
 */
export type RenderCall = {
	prompt: string
	refs: Buffer[]
	size: Dimensions
	transparent: boolean
}

/**
 * Cassette-backed image-render handle for the runner tests, same wire shape
 * the cassette author records image rows with (JSON `/images/edits` bodies
 * carrying data-url references — the author documents why multipart cannot
 * replay). The handle:
 *  - records every invocation into `calls` (per-step call counts and the
 *    reference-picking assertions);
 *  - dispatches through the caller-provided fetch — strict replay in unit
 *    tests, so every image request must match a committed cassette row and
 *    any uncasseted call fails closed;
 *  - answers exactly the recorded bytes (synthetic tiny webp, never real
 *    images);
 *  - can be scripted to fail (`failOn` positions) before any dispatch for
 *    the step-failure tests — the failure is a render error result, the
 *    same shape the real imageRenderer returns on provider errors;
 *  - honors the constructor-bound `signal`: when the analysis is stopped
 *    while a generation is in flight, the in-flight invocation resolves to
 *    `{ error: { code: 'cancelled' } }` — the same shape the real
 *    imageRenderer returns when its `signal` aborts the SDK request. A
 *    generation that completes before the abort still returns its bytes,
 *    which the step persists before honoring the interruption, so resume
 *    regenerates only what is actually missing.
 */
export function renderFor(options: {
	calls: RenderCall[]
	fetch: typeof globalThis.fetch
	/** When set, invocations at these positions (0-based) fail pre-dispatch. */
	failOn?: readonly number[]
	/**
	 * Deterministic in-flight hold: the invocation at this position calls
	 * `onHoldEntered` and then waits on `holdRelease` before dispatching, so
	 * a test can stop the analysis with a generation genuinely in flight — no
	 * wall-clock guessing. The hold resolves the invocation to a cancelled
	 * error result if the bound `signal` aborts first (mirroring the real
	 * signal-wired renderer); once released without an abort the generation
	 * proceeds to completion.
	 */
	holdAt?: number
	onHoldEntered?: () => void
	holdRelease?: Promise<void>
	/** Abort signal the constructed handle is bound to (mirrors production). */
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
			// 在飞中断：等「测试释放」与「signal 中止」谁先到来。signal 先
			// 落下则本次生成按取消收尾（与真实 imageRenderer 的 signal 中止
			// SDK 请求同形状）；测试先释放则生成继续走完、照常返回字节——
			// 完成于中断之前的付费生成不落盘就丢是双重烧钱。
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
			if (outcome === 'aborted')
				return {
					error: {
						code: 'cancelled' as const,
						message: '图片测试已取消。',
					},
				}
		}
		if (options.failOn?.includes(index))
			return {
				error: {
					code: 'network' as const,
					message: '图片服务暂时不可用（脚本化失败）',
				},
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
		if (!response.ok)
			return {
				error: {
					code: 'unknown' as never,
					message: `图片生成失败：HTTP ${response.status}`,
				},
			}
		const payload = (await response.json()) as {
			data?: { b64_json?: string }[]
		}
		const b64 = payload.data?.[0]?.b64_json
		if (!b64)
			return {
				error: {
					code: 'unknown' as never,
					message: '图片生成失败：空响应',
				},
			}
		return { bytes: Buffer.from(b64, 'base64') }
	}
}

/**
 * Strict-replay fetch for the runner tests' image channel: every
 * `/images/edits` request must hit a committed cassette row. Constructed per
 * test so cursor positions never leak between tests.
 */
export function strictImageFetch(): typeof globalThis.fetch {
	return createReplayFetch({ mode: 'strict', directory })
}

import { scriptedDescriptionItems } from './provider'

/**
 * Shared constants for the e2e scenario and the Playwright spec that
 * replays it (tests/e2e/style-library.spec.ts). The spec types exactly
 * these strings; the recording embeds them in the describe/sample/trial
 * requests, so the two sides must never drift apart.
 */

/** User description the spec types into the create dialog. */
export const e2eUserDescription = '色彩鲜艳，线条干净，饱和度高。'

/** The 上色 line as the spec edits it on the detail page before redrawing. */
export const e2eEditedColoring =
	'赛璐璐平涂，色块边界硬，饱和度极高，肤色偏暖粉橙。'

// 录制落库的生成描述就是 provider 脚本回答的原文——constants 从它推导，
// 两边共享一份数据，重录时 assert 保证磁带里的描述与这里逐字一致。

export function formatE2eDescription(items: Record<string, string>): string {
	return [
		['lines', '线条'],
		['coloring', '上色'],
		['shading', '阴影'],
		['eyes', '眼睛'],
		['hair', '头发'],
		['clothes', '衣服'],
		['overall', '整体'],
		['avoid', '不要什么'],
	]
		.map(([key, title]) => `${title}：${items[key]}`)
		.join('\n')
}

/** Generated description as the scripted describe lands it (unedited). */
export const e2eGeneratedDescription = formatE2eDescription(
	scriptedDescriptionItems,
)

/** Generated description after the spec's 上色 edit. */
export const e2eEditedGeneratedDescription = formatE2eDescription({
	...scriptedDescriptionItems,
	coloring: e2eEditedColoring,
})
