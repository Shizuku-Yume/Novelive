import { randomUUID } from 'node:crypto'
import type { AgentMessage, StreamFn } from '@earendil-works/pi-agent-core'
import type { AssistantMessage } from '@earendil-works/pi-ai'
import { runCoreAgent } from '../../agent-runtime'
import type { DomainProject } from '../../domain'
import { usageConnections } from '../../infra/usage'
import type { BoundTextModel } from '../../models'
import { scopedUsage } from '../../usage'

export interface StoryRequest {
	project: DomainProject
	workId: string
	target: { model: BoundTextModel; apiKey?: string }
	systemPrompt: string
	/** 最后一条必须是玩家说的话。 */
	messages: readonly { role: 'user' | 'assistant'; content: string }[]
	onLine: (line: string) => void
	streamFn?: StreamFn
	fetch?: typeof globalThis.fetch
	signal: AbortSignal
}

const textOf = (message: AssistantMessage) =>
	message.content
		.map((part) => (part.type === 'text' ? part.text : ''))
		.join('')

function asAgentMessage(
	{ role, content }: StoryRequest['messages'][number],
	{ api, provider, id }: BoundTextModel,
): AgentMessage {
	const timestamp = Date.now()
	if (role === 'user') return { role, content, timestamp }
	return {
		role,
		content: [{ type: 'text', text: content }],
		api,
		provider,
		model: id,
		usage: {
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 0,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason: 'stop',
		timestamp,
	}
}

/** 跑一轮纯文字输出，写完一行就交出一行；断线由 pi 续接，已交出的行不重复。 */
export async function tell({
	project,
	workId,
	target: { model, apiKey },
	systemPrompt,
	messages,
	onLine,
	streamFn,
	fetch,
	signal,
}: StoryRequest) {
	const usage = scopedUsage(project.database, workId, randomUUID(), 'chat')
	let handed = 0
	const hand = (text: string, done: boolean) => {
		const lines = text.split('\n')
		const ready = done ? lines.length : lines.length - 1
		for (; handed < ready; handed++) onLine(lines[handed])
	}
	const history = messages.map((message) => asAgentMessage(message, model))
	const { lastAssistantMessage } = await runCoreAgent({
		model,
		apiKey,
		systemPrompt,
		messages: history.slice(0, -1),
		prompt: history.at(-1),
		streamFn,
		fetch,
		signal,
		onEvent(event) {
			if (event.type === 'message_update' && event.message.role === 'assistant')
				hand(textOf(event.message), false)
		},
		onRequestUsage: (used) =>
			usage.begin(
				'chat',
				model.id,
				'text',
				usageConnections.has(model) ? model : undefined,
			)({
				inputTokens: used.input,
				outputTokens: used.output,
				cacheReadTokens: used.cacheRead,
			}),
	})
	if (lastAssistantMessage) hand(textOf(lastAssistantMessage), true)
}
