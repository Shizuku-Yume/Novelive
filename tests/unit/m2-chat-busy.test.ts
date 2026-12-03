import { expect, test, vi } from 'vitest'
import type { ChatServiceState } from '../../packages/creator/src/chat/service-state'
import {
	activeRunCount,
	publishActiveRuns,
} from '../../packages/creator/src/chat/service-state'
import {
	createChatFixture,
	workId,
} from '../fixtures/cassettes/m2-chat/fixture'

/**
 * IPC-26: chat/agent workflow runs must count toward the host's power-save
 * accounting exactly like production does. The runtime folds the callback
 * into `production.active`; these tests pin the service-side contract.
 */

function stateWith(
	active: string[],
	jobs: number,
	reported = 0,
	options: object = {},
): ChatServiceState {
	return {
		active: new Map(active.map((id) => [id, {}])),
		jobs: new Map(
			Array.from({ length: jobs }, () => [
				Promise.resolve(),
				new AbortController(),
			]),
		),
		options,
		reportedActiveRuns: reported,
	} as unknown as ChatServiceState
}

test('activeRunCount totals active turns and watched workflow jobs', () => {
	expect(activeRunCount(stateWith([], 0))).toBe(0)
	expect(activeRunCount(stateWith(['s1'], 0))).toBe(1)
	expect(activeRunCount(stateWith(['s1', 's2'], 3))).toBe(5)
})

test('publishActiveRuns reports transitions only, never repeats a count', () => {
	const listener = vi.fn()
	const onError = vi.fn()
	const state = stateWith([], 0, 0, { onActiveRunsChange: listener, onError })

	// 0 → 0 is the initial state: nothing to report.
	publishActiveRuns(state)
	expect(listener).not.toHaveBeenCalled()

	state.active.set('s1', {} as never)
	publishActiveRuns(state)
	expect(listener).toHaveBeenLastCalledWith(1)

	// Same count again — no duplicate publication.
	publishActiveRuns(state)
	expect(listener).toHaveBeenCalledTimes(1)

	state.active.delete('s1')
	publishActiveRuns(state)
	expect(listener).toHaveBeenLastCalledWith(0)
	expect(listener).toHaveBeenCalledTimes(2)
	expect(onError).not.toHaveBeenCalled()
})

test('a throwing listener cannot break chat logic and surfaces via onError', () => {
	const onError = vi.fn()
	const state = stateWith([], 0, 0, {
		onActiveRunsChange: () => {
			throw new Error('listener bug')
		},
		onError,
	})
	state.active.set('s1', {} as never)
	expect(() => publishActiveRuns(state)).not.toThrow()
	expect(onError).toHaveBeenCalledTimes(1)
})

test('a chat turn drives the busy count up for its duration and back to zero', async () => {
	const counts: number[] = []
	let fixture: Awaited<ReturnType<typeof createChatFixture>> | undefined
	try {
		fixture = await createChatFixture({
			replay: {
				mode: 'replay',
				fetch: async () => {
					const chunk = JSON.stringify({
						choices: [
							{
								index: 0,
								delta: { role: 'assistant', content: 'Acknowledged.' },
								finish_reason: 'stop',
							},
						],
					})
					return new Response(`data: ${chunk}\n\ndata: [DONE]\n\n`, {
						headers: { 'content-type': 'text/event-stream' },
					})
				},
			},
			onActiveRunsChange: (count: number) => counts.push(count),
		} as never)
		const {
			session: { sessionId },
		} = await fixture.call('chat.create', { workId })
		await fixture.send(sessionId, '你好')
		// send() returns once the turn launches; the run itself finishes when
		// the terminal chat.message event arrives — wait for it.
		await fixture.waitFor(
			(event) => event.sessionId === sessionId && event.status === 'done',
		)
		// The sequence must include the up-edge and the down-edge in order.
		expect(counts[0]).toBe(1)
		expect(counts.at(-1)).toBe(0)
		expect(counts.length).toBeGreaterThanOrEqual(2)
	} finally {
		await fixture?.close()
	}
})
