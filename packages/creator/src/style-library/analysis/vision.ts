import {
	type Api,
	calculateCost,
	type Model,
	type Usage,
} from '@earendil-works/pi-ai'
import sharp from 'sharp'
import type { AgentContext } from '../../agent/index.js'
import {
	buildTextModel,
	createTextStream,
	type TextConnection,
} from '../../models/text/index.js'
/**
 * classify/describe 共用的视觉模型调用基建。
 *
 * 用量：画风库没有工程上下文，stream 内部的 recordTextUsage 落不了库
 * （withUsage 无 store 时是 no-op），所以步骤必须把用量交给
 * StepContext.recordUsage。内核不把 usage 挂在 RunResult 上，这里从
 * ctx.events 的 request 事件把每次请求的 usage 累加起来，run 结束后
 * 由步骤记一行。并发调用各自建 capture，互不串行。
 */

export type UsageTotals = {
	input: number
	output: number
	cacheRead: number
	cacheWrite: number
}

export function usageCapture(): {
	events: (event: { kind: string; [key: string]: unknown }) => void
	totals: UsageTotals
} {
	const totals: UsageTotals = {
		input: 0,
		output: 0,
		cacheRead: 0,
		cacheWrite: 0,
	}
	return {
		totals,
		events(event) {
			if (event.kind !== 'request') return
			totals.input += typeof event.input === 'number' ? event.input : 0
			totals.output += typeof event.output === 'number' ? event.output : 0
			totals.cacheRead +=
				typeof event.cacheRead === 'number' ? event.cacheRead : 0
			totals.cacheWrite +=
				typeof event.cacheWrite === 'number' ? event.cacheWrite : 0
		},
	}
}

export function totalsToUsage(totals: UsageTotals, model?: Model<Api>): Usage {
	const usage: Usage = {
		input: totals.input,
		output: totals.output,
		cacheRead: totals.cacheRead,
		cacheWrite: totals.cacheWrite,
		totalTokens: totals.input + totals.output,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
	}
	if (model) usage.cost = calculateCost(model, usage)
	return usage
}

/**
 * 视觉结构化调用的内核上下文：走与其余创作端一致的 createTextStream
 * 通道（NL_REPLAY cassette/replay 由它默认接管），signal 直达传输层。
 */
export function visionAgentContext(
	connection: TextConnection,
	signal: AbortSignal,
	events: (event: { kind: string; [key: string]: unknown }) => void,
): AgentContext {
	const model = buildTextModel(connection)
	const stream = createTextStream()
	return {
		model,
		stream: (current, context, streamOptions) =>
			stream(current, context, {
				...streamOptions,
				apiKey: connection.apiKey,
				signal,
			} as Parameters<typeof stream>[2]),
		apiKey: connection.apiKey,
		signal,
		events: events as AgentContext['events'],
	}
}

/** 上传图 infer 线格式 mimeType：画风库只收 png/jpg/jpeg/webp（契约 §1）。 */
export function mimeTypeOf(file: string): string {
	if (file.endsWith('.webp')) return 'image/webp'
	if (file.endsWith('.jpg') || file.endsWith('.jpeg')) return 'image/jpeg'
	return 'image/png'
}

/**
 * 透明 PNG/WebP 直接发给视觉模型会被误判成深色渐变背景（research 第 3 轮）：
 * 带 alpha 通道时先铺纯白底再转 PNG，不带 alpha 的图保持原字节不重编码。
 */
export async function prepareVisionImage(
	bytes: Buffer | Uint8Array,
	fileName: string,
): Promise<{ mimeType: string; bytes: Buffer }> {
	const input = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes)
	const metadata = await sharp(input).metadata()
	if (metadata.hasAlpha) {
		const flattened = await sharp(input)
			.flatten({ background: '#ffffff' })
			.png()
			.toBuffer()
		return { mimeType: 'image/png', bytes: flattened }
	}
	return { mimeType: mimeTypeOf(fileName), bytes: input }
}
