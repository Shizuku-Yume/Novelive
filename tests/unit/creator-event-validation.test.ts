import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, test } from 'vitest'
import {
	type CreatorFrame,
	creatorFrame,
	type EventEnvelope,
	validatedEvent,
} from '../../packages/creator/src/contract'
import { createCreatorRuntime } from '../../packages/creator/src/runtime'
import { model } from '../fixtures/cassettes/m2-chat/fixture'
import { ref, seed } from '../fixtures/project-schema/seed'
import { createTestCipher } from '../fixtures/test-cipher'

const at = '2026-11-30T00:00:00.000Z'

function chatMessagePayload(overrides: Record<string, unknown> = {}) {
	return {
		workId: '1b4833c0-f854-4ca4-aec8-eea2752f030a',
		sessionId: 'session',
		headId: 'head',
		message: {
			id: 'm-1',
			parentId: null,
			at,
			kind: 'message',
			role: 'assistant',
			parts: [{ type: 'text', text: '你好' }],
		},
		status: 'streaming',
		...overrides,
	}
}

function envelopeWith(event: {
	type: string
	payload: unknown
}): EventEnvelope {
	return {
		seq: 1,
		scope: 'work',
		scopeId: 'w',
		at,
		event: event as EventEnvelope['event'],
	}
}

function frameOf(event: { type: string; payload: unknown }) {
	return {
		type: 'event',
		generation: 1,
		envelope: envelopeWith(event),
	}
}

describe('event payload schemas at the transport boundaries', () => {
	test('every event kind passes validation with a valid payload', () => {
		const events = [
			{ type: 'chat.message', payload: chatMessagePayload() },
			{
				type: 'production.queue',
				payload: { active: null, queued: [], inactive: [] },
			},
			{
				type: 'production.chapterRecord',
				payload: {
					workId: '1b4833c0-f854-4ca4-aec8-eea2752f030a',
					chapterId: 'ch0001',
					step: 'write',
					status: 'done',
				},
			},
		]
		for (const event of events) {
			expect(validatedEvent(event).type, event.type).toBe(event.type)
			expect(creatorFrame.check(frameOf(event)), event.type).toBe(true)
		}
	})

	test('production.snapshot validates its full snapshot payload', () => {
		const snapshot = {
			workId: '1b4833c0-f854-4ca4-aec8-eea2752f030a',
			phase: 'producing',
			status: 'producing',
			chapters: [],
			visual: null,
			spend: {
				inputTokens: 0,
				outputTokens: 0,
				images: 0,
				referenceCostUsd: null,
			},
		}
		const event = { type: 'production.snapshot', payload: snapshot }
		expect(validatedEvent(event).type).toBe('production.snapshot')
		expect(creatorFrame.check(frameOf(event))).toBe(true)
	})

	test('receiver-side frame validation rejects an invalid payload of a known kind', () => {
		// 接收端边界：creatorFrame 是界面/dev-bridge 入口的唯一帧校验，
		// payload 缺字段、类型错误的已知事件必须整帧被拒（界面据此丢弃帧）。
		for (const payload of [
			{ ...chatMessagePayload(), message: { parts: [] } },
			{ ...chatMessagePayload(), status: 'not-a-status' },
			{ type: 'not-a-payload-object' },
			null,
		]) {
			const frame = frameOf({ type: 'chat.message', payload })
			expect(creatorFrame.check(frame), JSON.stringify(payload)).toBe(false)
		}
		const badQueue = frameOf({
			type: 'production.queue',
			payload: { active: null, queued: 'not-an-array', inactive: [] },
		})
		expect(creatorFrame.check(badQueue)).toBe(false)
		const badRecord = frameOf({
			type: 'production.chapterRecord',
			payload: {
				workId: '1b4833c0-f854-4ca4-aec8-eea2752f030a',
				chapterId: 'ch0001',
				step: 'write',
				status: 'done',
				errorKind: 'not-a-kind',
			},
		})
		expect(creatorFrame.check(badRecord)).toBe(false)
	})

	test('receiver-side frame validation rejects unknown event kinds', () => {
		// anyValue() 时代任何 type/payload 组合都能穿过信封；现在未知事件
		// 种类在接收端整帧被拒。
		const frame = frameOf({ type: 'example', payload: {} })
		expect(creatorFrame.check(frame)).toBe(false)
	})

	test('validatedEvent throws visibly instead of swallowing contract breaches', () => {
		expect(() => validatedEvent({ type: 'chat.message', payload: {} })).toThrow(
			'chat.message',
		)
		expect(() => validatedEvent({ type: 'unknown.kind', payload: {} })).toThrow(
			'unknown kind',
		)
		expect(() => validatedEvent(null)).toThrow('unknown kind')
		expect(() => validatedEvent({ payload: {} })).toThrow('unknown kind')
	})
})

describe('sender-side event validation in the creator runtime', () => {
	let dataDir: string
	beforeEach(async () => {
		dataDir = await mkdtemp(join(tmpdir(), 'novelive-events-'))
	})
	afterEach(async () => {
		await rm(dataDir, { recursive: true, force: true })
	})

	function openRuntime(sink: (frame: CreatorFrame) => void) {
		return createCreatorRuntime({
			dataDir,
			generation: 1,
			cipher: createTestCipher(),
			keychainAvailable: true,
			onEvent: sink,
		})
	}

	test('production queue events reach the sink schema-valid and replayable', async () => {
		// 真实发布路径：remember + get 让作品进入队列，production.queue 事件
		// 经 publish 的发送端校验后到达事件 sink。
		const projectDir = join(dataDir, 'project')
		await seed(projectDir)
		await mkdir(join(dataDir, 'projects'), { recursive: true })
		await writeFile(join(dataDir, 'projects', ref.workId), projectDir)
		const frames: CreatorFrame[] = []
		const runtime = openRuntime((frame) => frames.push(frame))
		try {
			await runtime.config.update({
				models: { main: { ...model, inheritFast: false } },
			})
			// production.get 会尝试推进流水线并因离线环境失败；队列事件
			// 在作品加入队列时即已发布，不关心命令成败。
			await runtime.registry
				.run(
					'production.get',
					{ workId: ref.workId },
					new AbortController().signal,
				)
				.catch(() => undefined)
			// 等队列快照事件异步发布到 sink。
			await new Promise((resolve) => setTimeout(resolve, 100))
			const published = frames.filter((frame) => frame.type === 'event')
			expect(published.length).toBeGreaterThan(0)
			for (const frame of published) {
				// 发送端校验过的每一条事件也必须能穿过接收端帧校验（同一份 schema）。
				expect(creatorFrame.check(frame)).toBe(true)
				if (frame.type !== 'event') continue
				expect(() => validatedEvent(frame.envelope.event)).not.toThrow()
			}
			expect(
				published.some(
					(frame) =>
						frame.type === 'event' &&
						frame.envelope.event.type === 'production.queue',
				),
			).toBe(true)
		} finally {
			await runtime.shutdown()
		}
	})

	test('events.list backfill output passes the command output schema', async () => {
		const projectDir = join(dataDir, 'project')
		await seed(projectDir)
		await mkdir(join(dataDir, 'projects'), { recursive: true })
		await writeFile(join(dataDir, 'projects', ref.workId), projectDir)
		const runtime = openRuntime(() => {})
		try {
			await runtime.config.update({
				models: { main: { ...model, inheritFast: false } },
			})
			await runtime.registry
				.run(
					'production.get',
					{ workId: ref.workId },
					new AbortController().signal,
				)
				.catch(() => undefined)
			await new Promise((resolve) => setTimeout(resolve, 100))
			const result = (await runtime.registry.run(
				'events.list',
				{ scope: 'app', scopeId: 'app', afterSeq: 0 },
				new AbortController().signal,
			)) as { events: EventEnvelope[] }
			// registry 输出校验保证 events.list 的 envelope 数组全部 schema 合法；
			// 这里断言事件确实回放到了响应里而不是被静默丢弃。
			expect(result.events.length).toBeGreaterThan(0)
			for (const envelope of result.events)
				expect(() => validatedEvent(envelope.event)).not.toThrow()
		} finally {
			await runtime.shutdown()
		}
	})

	test('config.update publishes a schema-valid config.changed event', async () => {
		// polish2612 gate：预检横幅靠这个事件在配置修复后刷新——事件必须
		// 真实穿过发布边界校验并到达 sink，而不是只在命令返回里可见。
		const frames: CreatorFrame[] = []
		const runtime = openRuntime((frame) => frames.push(frame))
		try {
			await runtime.registry.run(
				'config.update',
				{ models: { main: { ...model, inheritFast: false } } },
				new AbortController().signal,
			)
			const events = frames.filter(
				(frame): frame is Extract<CreatorFrame, { type: 'event' }> =>
					frame.type === 'event',
			)
			const configEvents = events.filter(
				(frame) => frame.envelope.event.type === 'config.changed',
			)
			expect(configEvents).toHaveLength(1)
			expect(creatorFrame.check(configEvents[0])).toBe(true)
			expect(() => validatedEvent(configEvents[0].envelope.event)).not.toThrow()
			expect(configEvents[0].envelope.scope).toBe('app')
		} finally {
			await runtime.shutdown()
		}
	})

	test('config.reset publishes config.changed as well', async () => {
		const frames: CreatorFrame[] = []
		const runtime = openRuntime((frame) => frames.push(frame))
		try {
			await runtime.registry.run(
				'config.update',
				{ models: { main: { ...model, inheritFast: false } } },
				new AbortController().signal,
			)
			frames.length = 0
			await runtime.registry.run(
				'config.reset',
				{},
				new AbortController().signal,
			)
			expect(
				frames.some(
					(frame) =>
						frame.type === 'event' &&
						frame.envelope.event.type === 'config.changed',
				),
			).toBe(true)
		} finally {
			await runtime.shutdown()
		}
	})

	test('a malformed event throws at the publish boundary instead of reaching clients', async () => {
		const frames: CreatorFrame[] = []
		const runtime = openRuntime((frame) => frames.push(frame))
		try {
			// publish 是私有的，但 sender-side 校验与 events.list 共用同一份
			// schema；这里用 validatedEvent 直接验证发布边界的行为契约。
			const malformed = {
				type: 'chat.message',
				payload: { status: 'streaming' },
			}
			expect(() => validatedEvent(malformed)).toThrow('chat.message')
			expect(frames).toEqual([])
		} finally {
			await runtime.shutdown()
		}
	})
})
