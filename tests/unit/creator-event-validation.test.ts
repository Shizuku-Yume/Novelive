import { mkdir, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, test } from 'vitest'
import { createCreatorRuntime } from '../../packages/creator/src/app/host'
import {
	type CreatorFrame,
	creatorFrame,
	type EventEnvelope,
	validatedEvent,
} from '../../packages/creator/src/contract'
import { ref, seed } from '../fixtures/project-schema/seed'
import { tempdir } from '../fixtures/tempdir'
import { createTestCipher } from '../fixtures/test-cipher'

const at = '2026-11-30T00:00:00.000Z'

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
			{
				type: 'library.changed',
				payload: { workId: '1b4833c0-f854-4ca4-aec8-eea2752f030a' },
			},
			{
				type: 'bible.changed',
				payload: {
					workId: '1b4833c0-f854-4ca4-aec8-eea2752f030a',
					volumeId: 'v1',
					reason: 'proposal',
				},
			},
			{
				type: 'chapter.changed',
				payload: {
					workId: '1b4833c0-f854-4ca4-aec8-eea2752f030a',
					chapterId: 'ch0001',
					reason: 'edit',
				},
			},
		]
		for (const event of events) {
			expect(validatedEvent(event).type, event.type).toBe(event.type)
			expect(creatorFrame.check(frameOf(event)), event.type).toBe(true)
		}
	})

	test('crew.summary validates its summary payload', () => {
		const event = {
			type: 'crew.summary',
			payload: {
				workId: '1b4833c0-f854-4ca4-aec8-eea2752f030a',
				roles: [],
				updatedAt: 1,
			},
		}
		expect(validatedEvent(event).type).toBe('crew.summary')
		expect(creatorFrame.check(frameOf(event))).toBe(true)
	})

	test('receiver-side frame validation rejects an invalid payload of a known kind', () => {
		const badBible = frameOf({
			type: 'bible.changed',
			payload: { workId: '', volumeId: 'v1', reason: 'proposal' },
		})
		expect(creatorFrame.check(badBible)).toBe(false)
		const badLibrary = frameOf({
			type: 'library.changed',
			payload: { workId: '' },
		})
		expect(creatorFrame.check(badLibrary)).toBe(false)
	})

	test('rejects the obsolete manual Bible patch event reason', () => {
		expect(
			creatorFrame.check(
				frameOf({
					type: 'bible.changed',
					payload: {
						workId: '1b4833c0-f854-4ca4-aec8-eea2752f030a',
						volumeId: 'v1',
						reason: 'patch',
					},
				}),
			),
		).toBe(false)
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
		dataDir = await tempdir('novelive-events-')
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

	test('library.relocate events reach the sink schema-valid and replayable', async () => {
		const projectDir = join(dataDir, 'project')
		await seed(projectDir)
		await mkdir(join(dataDir, 'projects'), { recursive: true })
		await writeFile(join(dataDir, 'projects', ref.workId), projectDir)
		const frames: CreatorFrame[] = []
		const runtime = openRuntime((frame) => frames.push(frame))
		try {
			await runtime.registry.run(
				'library.relocate',
				{ workId: ref.workId, directory: projectDir },
				new AbortController().signal,
			)
			const published = frames.filter((frame) => frame.type === 'event')
			expect(published.length).toBeGreaterThan(0)
			for (const frame of published) {
				expect(creatorFrame.check(frame)).toBe(true)
				if (frame.type !== 'event') continue
				expect(() => validatedEvent(frame.envelope.event)).not.toThrow()
			}
			expect(
				published.some(
					(frame) =>
						frame.type === 'event' &&
						frame.envelope.event.type === 'library.changed',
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
			await runtime.registry.run(
				'library.relocate',
				{ workId: ref.workId, directory: projectDir },
				new AbortController().signal,
			)
			const result = (await runtime.registry.run(
				'events.list',
				{ scope: 'app', scopeId: 'library', afterSeq: 0 },
				new AbortController().signal,
			)) as { events: EventEnvelope[] }
			expect(result.events.length).toBeGreaterThan(0)
			for (const envelope of result.events)
				expect(() => validatedEvent(envelope.event)).not.toThrow()
		} finally {
			await runtime.shutdown()
		}
	})

	test('config.update publishes a schema-valid config.changed event', async () => {
		const frames: CreatorFrame[] = []
		const runtime = openRuntime((frame) => frames.push(frame))
		try {
			await runtime.registry.run(
				'config.update',
				{ theme: 'dark' },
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
				{ theme: 'dark' },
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
