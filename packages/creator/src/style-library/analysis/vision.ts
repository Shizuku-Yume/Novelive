import type { ImageContent, TextContent } from '@earendil-works/pi-ai'
import type { Schema, Static } from '@earendil-works/pi-schema'
import { AgentRuntimeError, runStructuredOutput } from '../../agent-runtime'
import {
	buildTextModel,
	type PrepareLlmImageOptions,
	prepareLlmImage,
	type TextConnection,
} from '../../models'
import { createReplayFetch } from '../../replay'
import type { UsageRecorder } from '../types'

export type VisionStructuredOptions<TSchema extends Schema<unknown>> = {
	connection: TextConnection
	signal: AbortSignal
	systemPrompt: string
	userMessage: (TextContent | ImageContent)[]
	toolName: string
	toolDescription: string
	outputSchema: TSchema
	recordUsage: UsageRecorder
}

export type VisionStructuredResult<T> =
	| { status: 'ok'; value: T }
	| { status: 'policy_blocked'; reason: string }

/**
 * classify/describe/审核/补画/试画共用的视觉结构化调用通道：
 * 经 buildTextModel + createReplayFetch + runStructuredOutput 走与其余创作端一致的
 * 传输与回放层（NL_REPLAY cassette/replay 由 createReplayFetch 接管），
 * 并把精确的 usage 直接交给 StepContext.recordUsage。
 */
export async function runVisionStructured<TSchema extends Schema<unknown>>(
	options: VisionStructuredOptions<TSchema>,
): Promise<VisionStructuredResult<Static<TSchema>>> {
	const model = buildTextModel(options.connection)
	const result = await runStructuredOutput({
		model,
		systemPrompt: options.systemPrompt,
		userMessage: options.userMessage,
		toolName: options.toolName,
		toolDescription: options.toolDescription,
		outputSchema: options.outputSchema,
		fetch: createReplayFetch(),
		apiKey: options.connection.apiKey,
		cacheRetention: 'long',
		signal: options.signal,
		beginUsage: (requestKey) =>
			options.recordUsage('text', options.connection.model, model, requestKey),
	}).catch((error: unknown) => {
		if (error instanceof AgentRuntimeError && error.code === 'content_policy')
			return { status: 'policy_blocked' as const, reason: error.message }
		throw error
	})
	if (result.status === 'policy_blocked') {
		return {
			status: 'policy_blocked',
			reason: '模型触发安全审查策略，拒绝生成内容。',
		}
	}
	return { status: 'ok', value: result.value }
}

/**
 * 透明 PNG/WebP 直接发给视觉模型会被误判成深色渐变背景（research 第 3 轮）：
 * 统一走 prepareLlmImage 铺纯白底并按长边/体积上限压缩，避免高分原图撑爆请求体。
 */
export async function prepareVisionImage(
	bytes: Buffer | Uint8Array,
	_fileName?: string,
	options?: PrepareLlmImageOptions,
): Promise<{ mimeType: string; bytes: Buffer }> {
	const prepared = await prepareLlmImage(bytes, {
		background: '#ffffff',
		flattenAlpha: true,
		...options,
	})
	return { mimeType: prepared.mimeType, bytes: prepared.bytes }
}
