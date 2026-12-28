import type {
	AgentEvent,
	AgentMessage,
	AgentTool,
	StreamFn,
	ThinkingLevel,
} from '@earendil-works/pi-agent-core'
import type {
	Api,
	AssistantMessage,
	CacheRetention,
	ImageContent,
	Model,
	TextContent,
	Usage,
} from '@earendil-works/pi-ai'
import { compile, type Schema, type Static } from '@earendil-works/pi-schema'
import {
	type AgentToolDefinition,
	type CoreAgentRunOptions,
	runCoreAgent,
} from './core-runner.js'
import { AgentRuntimeError, isContentPolicyMessage } from './errors.js'
import type { StallGuardOptions } from './stall-guard.js'

export interface StructuredRunOptions<TSchema extends Schema<unknown>> {
	model: Model<Api>
	systemPrompt: string
	userMessage: string | (TextContent | ImageContent)[]
	toolName: string
	toolDescription: string
	outputSchema: TSchema
	extraTools?: AgentToolDefinition[]
	validate?: (
		value: Static<TSchema>,
	) => string | null | undefined | Promise<string | null | undefined>
	streamFn?: StreamFn
	fetch?: typeof globalThis.fetch
	apiKey?: string
	cacheRetention?: CacheRetention
	headers?: Record<string, string | null>
	samplingParams?: Record<string, unknown>
	thinkingLevel?: ThinkingLevel
	signal?: AbortSignal
	stallGuard?: StallGuardOptions | false
	onEvent?: (event: AgentEvent) => void | Promise<void>
	beginUsage?: CoreAgentRunOptions['beginUsage']
	onRequestUsage?: (usage: Usage) => void
}

export type StructuredRunResult<T> =
	| {
			status: 'ok'
			value: T
			usage: Usage
			messages: AgentMessage[]
	  }
	| {
			status: 'policy_blocked'
			reason: string
			usage: Usage
			messages: AgentMessage[]
	  }

function extractAssistantText(message: AssistantMessage): string {
	const parts: string[] = []
	for (const block of message.content) {
		if (block.type === 'text') {
			parts.push(block.text)
		}
	}
	return parts.join('\n')
}

export async function runStructuredOutput<TSchema extends Schema<unknown>>(
	options: StructuredRunOptions<TSchema>,
): Promise<StructuredRunResult<Static<TSchema>>> {
	const validator = compile(options.outputSchema)

	let submitted: { value: Static<TSchema> } | undefined
	let policyBlockedReason: string | undefined
	let nudgedForMissingSubmission = false
	let needsSubmissionReminder = false

	const submitTool: AgentTool<TSchema, { accepted: boolean }> = {
		name: options.toolName,
		label: options.toolName,
		description: options.toolDescription,
		parameters: options.outputSchema,
		execute: async (_toolCallId, params) => {
			const parsed = validator.validate(params)
			if (!parsed.ok) {
				const reason = parsed.errors
					.map((err) =>
						err.path ? `${err.path}: ${err.message}` : err.message,
					)
					.join('; ')
				return {
					content: [
						{
							type: 'text',
							text: reason || 'Structured output failed schema validation.',
						},
					],
					details: { accepted: false },
					isError: true,
				}
			}

			if (options.validate) {
				const customError = await options.validate(parsed.value)
				if (customError) {
					return {
						content: [{ type: 'text', text: customError }],
						details: { accepted: false },
						isError: true,
					}
				}
			}

			submitted = { value: parsed.value }
			return {
				content: [{ type: 'text', text: 'Submission accepted.' }],
				details: { accepted: true },
				terminate: true,
			}
		},
	}

	const userContent: (TextContent | ImageContent)[] =
		typeof options.userMessage === 'string'
			? [{ type: 'text', text: options.userMessage }]
			: options.userMessage

	const userAgentMessage: AgentMessage = {
		role: 'user',
		content: userContent,
		timestamp: Date.now(),
	}

	const result = await runCoreAgent({
		model: options.model,
		systemPrompt: options.systemPrompt,
		prompt: userAgentMessage,
		tools: [...(options.extraTools ?? []), submitTool],
		streamFn: options.streamFn,
		fetch: options.fetch,
		apiKey: options.apiKey,
		cacheRetention: options.cacheRetention,
		headers: options.headers,
		samplingParams: options.samplingParams,
		thinkingLevel: options.thinkingLevel,
		signal: options.signal,
		stallGuard: options.stallGuard,
		onEvent: options.onEvent,
		beginUsage: options.beginUsage,
		onRequestUsage: options.onRequestUsage,
		finishTurn: (turn) => {
			if (submitted) {
				return { action: 'end' }
			}
			if (
				turn.message.stopReason === 'error' ||
				turn.message.stopReason === 'aborted'
			) {
				return undefined
			}

			const hasToolCalls = turn.message.content.some(
				(block) => block.type === 'toolCall',
			)
			if (hasToolCalls) {
				return undefined
			}

			const assistantText = extractAssistantText(turn.message)
			if (isContentPolicyMessage(assistantText)) {
				policyBlockedReason =
					assistantText.trim() || '模型触发安全审查策略，拒绝生成内容。'
				return { action: 'end' }
			}

			if (!nudgedForMissingSubmission) {
				nudgedForMissingSubmission = true
				needsSubmissionReminder = true
				return { action: 'continue' }
			}

			return { action: 'end' }
		},
		prepareNextTurnWithContext: () => {
			if (!needsSubmissionReminder) {
				return undefined
			}
			needsSubmissionReminder = false
			return {
				messages: [
					{
						role: 'user',
						content: [
							{
								type: 'text',
								text: `请通过工具 ${options.toolName} 提交最终结构化结果。`,
							},
						],
						timestamp: Date.now(),
					},
				],
			}
		},
	})

	if (submitted) {
		return {
			status: 'ok',
			value: submitted.value,
			usage: result.usage,
			messages: result.messages,
		}
	}

	if (policyBlockedReason !== undefined) {
		return {
			status: 'policy_blocked',
			reason: policyBlockedReason,
			usage: result.usage,
			messages: result.messages,
		}
	}

	throw new AgentRuntimeError({
		code: 'invalid_state',
		title: '模型未按要求提交结构化结果',
		message: `模型未通过工具 ${options.toolName} 提交有效的结构化输出。`,
		suggestion:
			'请重试当前步骤；如果模型持续直接输出文本而未调用提交工具，可切换支持工具调用的模型。',
		actions: ['retry', 'switch_model'],
		retryable: true,
		details: { toolName: options.toolName },
	})
}
