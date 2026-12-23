import { randomUUID } from 'node:crypto'
import { setTimeout as delay } from 'node:timers/promises'
import type { StreamFn } from '@earendil-works/pi-agent-core'
import {
	type AgentRuntimeError,
	persistAgentMessage,
	producerState,
	type RoleSessionRuntime,
	runCoreAgent,
} from '../../agent-runtime'
import {
	extractTextFromAssistantMessage,
	findOrCreateProducerSession,
	type SchedulerEvent,
} from '../../crew'
import { createDisplayTextResolver, type DomainProject } from '../../domain'
import { chapterHeading } from '../../domain/assets'
import { preferences } from '../../domain/settings'
import { usageConnections } from '../../infra/usage'
import type { BoundTextModel } from '../../models'
import { scopedUsage } from '../../usage'
import { CREW_TOOL_DISPLAY_OPTIONS } from './event-projector'

const SYSTEM_PROMPT = `你是视觉小说制作组的制片，正在作品的主对话里主动向创作者说明刚发生的事。

- 只说一到三句，口语、具体。先说结果，再说需要对方做什么；不需要做什么就到此为止。
- 收到退回后的新成果时，说清这次按意见改了什么。
- 出问题时说明卡在哪、原因是什么、下一步可以怎么办。原因不明就直说不明。
- 重点说“刚发生”的事，其余只作背景，已经在推进或已解决的不提。
- 听你说话的是创作者，不是成员。退回意见是给画师、编剧看的，已经转到，不要转述成让对方去改、去画的要求。
- 只依据下面给出的内容，不补充、不推测，不重复最近已经说过的话。
- 确认和操作由界面上的卡片完成，不要列按钮，不要让对方回复“同意”。
- 不出现内部编号、工具名、英文状态词，不用标题和列表。`

function describe(project: DomainProject, event: SchedulerEvent) {
	switch (event.type) {
		case 'gate_paused':
			return `流程停下等创作者确认：${event.card.title}。${event.card.summary}`
		case 'work_needs_attention':
			return `制作停下，需要处理：${event.detail}`
		case 'work_completed':
			return event.needsAttention
				? '本轮制作结束，还有内容需要创作者处理。'
				: '本轮制作全部完成。'
		case 'chapter_published': {
			const chapter = project.store.getChapter(event.workId, event.chapterId)
			return chapter && `${chapterHeading(chapter)}已经可以游玩。`
		}
	}
}

function recentText(project: DomainProject, sessionId: string, count: number) {
	return project.store
		.listSessionEntries(sessionId)
		.flatMap(({ kind, actor, content }) => {
			const { message, card, displaySummary } = content as {
				message?: Parameters<typeof extractTextFromAssistantMessage>[0]
				card?: { title?: string; summary?: string }
				displaySummary?: string
			}
			// 工具回执里会有成员自己已改好的参数错误，不当作进展讲。
			if (kind === 'card' && card && actor !== 'tool')
				return [`[卡片] ${card.title ?? ''}：${card.summary ?? ''}`]
			if (kind !== 'message' || !message) return []
			const text =
				displaySummary ?? extractTextFromAssistantMessage(message)?.trim()
			return text
				? [`[${actor === 'user' ? '创作者或流程' : '成员'}] ${text}`]
				: []
		})
		.slice(-count)
		.map((text) => text.slice(0, 600))
		.join('\n')
}

// 章节发布和随后的停顿前后脚到，合成一句说。
const settleMs = 500

interface ProducerVoiceDeps {
	resolveModel?: (
		role: 'producer',
		context: {
			workId: string
			sessionId: string
			workOverrides?: Preferences['memberModelOverrides']
			workFastOverrides?: Preferences['memberFastModelOverrides']
		},
	) => Promise<{ model: BoundTextModel; apiKey?: string }>
	streamFn?: StreamFn
	fetch?: typeof globalThis.fetch
}
type Preferences = ReturnType<typeof preferences>

/** 流程到达节点或停下时，制片在主对话里说一两句。没说成不影响制作。 */
export function createProducerVoice(deps: ProducerVoiceDeps) {
	const jobs = new Map<
		string,
		{ news: string[]; controller: AbortController; done: Promise<void> }
	>()
	const spoken = new Map<string, string>()

	async function speak(
		runtime: RoleSessionRuntime,
		workId: string,
		news: string[],
		sessionId: string | undefined,
		signal: AbortSignal,
	) {
		const { project } = runtime
		const producer = findOrCreateProducerSession(project, workId)
		// 创作者正在和制片说话时不插嘴，这一轮的状态里已经包含最新进展。
		if (runtime.registry.isRunning(producer.sessionId)) return
		const current = preferences(project, workId)
		const target = await deps.resolveModel?.('producer', {
			workId,
			sessionId: producer.sessionId,
			workOverrides: current.memberModelOverrides,
			workFastOverrides: current.memberFastModelOverrides,
		})
		if (!target || signal.aborted) return
		const { model, apiKey } = target
		const usage = scopedUsage(project.database, workId, randomUUID(), 'chat')
		const { lastAssistantMessage } = await runCoreAgent({
			model,
			apiKey,
			systemPrompt: SYSTEM_PROMPT,
			prompt: [
				`刚发生：\n${news.join('\n')}`,
				sessionId &&
					sessionId !== producer.sessionId &&
					`成员最近的交付：\n${recentText(project, sessionId, 3)}`,
				`主对话最近的内容：\n${recentText(project, producer.sessionId, 6)}`,
				`当前状态：\n${producerState(project, workId)}`,
			]
				.filter(Boolean)
				.join('\n\n'),
			streamFn: deps.streamFn,
			fetch: deps.fetch,
			signal,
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
		const text = extractTextFromAssistantMessage(lastAssistantMessage)?.trim()
		if (
			!lastAssistantMessage ||
			!text ||
			signal.aborted ||
			runtime.registry.isRunning(producer.sessionId)
		)
			return
		const resolve = createDisplayTextResolver(
			project,
			workId,
			CREW_TOOL_DISPLAY_OPTIONS,
		)
		const entry = await persistAgentMessage(
			project,
			producer.sessionId,
			{
				...lastAssistantMessage,
				content: [{ type: 'text', text: resolve(text) }],
			},
			{ actor: 'assistant' },
			signal,
		)
		runtime.streamBus.publishSessionDelta({
			workId,
			sessionId: producer.sessionId,
			role: 'producer',
			entrySeq: entry.seq,
			done: true,
			updatedAt: Date.now(),
		})
	}

	function handle(
		runtime: RoleSessionRuntime | undefined,
		event: SchedulerEvent,
	) {
		if (!runtime || !deps.resolveModel) return
		const { workId } = event
		const text = describe(runtime.project, event)
		if (!text || spoken.get(workId) === text) return
		spoken.set(workId, text)
		const running = jobs.get(workId)
		if (running) {
			running.news.push(text)
			return
		}
		const controller = new AbortController()
		const news = [text]
		const latest = runtime.project.store
			.listSessions(workId)
			.filter((s) => s.role !== 'producer' && s.lastEntryId)
			.sort((a, b) => b.updatedAt - a.updatedAt)[0]?.sessionId
		const done = (async () => {
			// 同一步常连着发几条事件，等它们到齐再说。
			while (news.length && !controller.signal.aborted) {
				await delay(settleMs, undefined, { signal: controller.signal })
				await speak(runtime, workId, news.splice(0), latest, controller.signal)
			}
		})()
			.catch((error: AgentRuntimeError) => {
				if (!controller.signal.aborted)
					console.warn('Producer update was not delivered', error.name)
			})
			.finally(() => {
				jobs.delete(workId)
			})
		jobs.set(workId, { news, controller, done })
	}

	async function clear(workId?: string) {
		const active = workId ? [jobs.get(workId)] : [...jobs.values()]
		for (const job of active) job?.controller.abort()
		await Promise.all(active.map((job) => job?.done))
		if (workId) spoken.delete(workId)
		else spoken.clear()
	}

	return { handle, clear }
}
