import { normalizeContext } from '@earendil-works/pi-ai'
import { expect, test } from 'vitest'
import {
	boundedTextEnd,
	estimatedInputTokens,
	fitAgentInput,
	remainingInputTokens,
	reservedReplyTokens,
} from '../../packages/creator/src/agent/input-budget'

/*
 * F6：token 估算走仓库唯一的 tokenizer（usage/reservation.ts），
 * 配额由模型上下文窗口推导。这些测试只断言调用方可见的行为：
 * 估算确定性、配额随窗口变化、拟合结果的消息形状。
 */

test('estimatedInputTokens is deterministic and counts CJK text as tokens, not bytes', () => {
	const text = '浮生六记，闲情记趣。'
	expect(estimatedInputTokens(text)).toBe(estimatedInputTokens(text))
	expect(estimatedInputTokens(text)).toBeGreaterThan(0)
	// The deleted bytes/3 estimate would report 20 for these 60 UTF-8 bytes;
	// the BPE tokenizer counts fewer CJK tokens than the byte heuristic.
	expect(estimatedInputTokens(text)).toBeLessThan(20)
	expect(estimatedInputTokens('a'.repeat(300))).toBeGreaterThan(
		estimatedInputTokens('a'.repeat(3)),
	)
})

test('reservedReplyTokens scales with the model context window', () => {
	const large = reservedReplyTokens(128_000, 16_384)
	const small = reservedReplyTokens(4096, 16_384)
	expect(large).toBeGreaterThan(small)
	// Never more than the caller requested, and never more than an eighth of the window.
	expect(reservedReplyTokens(128_000, 100)).toBe(100)
	expect(reservedReplyTokens(128_000, 16_384)).toBeLessThanOrEqual(
		Math.floor(128_000 / 8),
	)
	expect(small).toBe(Math.floor(4096 / 8))
})

test('remainingInputTokens subtracts measured conversation tokens from the window-derived allowance', () => {
	const messages = normalizeContext({
		messages: [
			{
				role: 'user',
				content: [{ type: 'text', text: '证据'.repeat(200) }],
				timestamp: 0,
			},
		],
	}).messages
	const wide = remainingInputTokens(messages, 128_000, 4096)
	const narrow = remainingInputTokens(messages, 8192, 4096)
	expect(wide).toBeGreaterThan(narrow)
	// The allowance difference is the window difference minus the
	// reply-reserve and estimator-margin differences: every quota derives
	// from the context window.
	expect(wide - narrow).toBe(
		128_000 -
			8192 -
			(Math.min(4096, Math.floor(128_000 / 8)) -
				Math.min(4096, Math.floor(8192 / 8))) -
			(Math.ceil(128_000 / 16) - Math.ceil(8192 / 16)),
	)
})

test('fitAgentInput leaves a fitting conversation untouched and uncapped', () => {
	const context = normalizeContext({
		messages: [
			{
				role: 'user',
				content: [{ type: 'text', text: 'short task input' }],
				timestamp: 0,
			},
		],
	})
	const fitted = fitAgentInput(context, 128_000, 4096)
	expect(fitted).not.toBeNull()
	expect(fitted?.context).toBe(context)
	expect(fitted?.output).toBe(4096)
})

test('fitAgentInput rejects a conversation that cannot fit instead of truncating required input', () => {
	const context = normalizeContext({
		messages: [
			{
				role: 'user',
				content: [{ type: 'text', text: `p0001: ${'原文'.repeat(20_000)}` }],
				timestamp: 0,
			},
		],
	})
	expect(fitAgentInput(context, 4096, 512)).toBeNull()
})

test('fitAgentInput throws when the model context window is missing', () => {
	const context = normalizeContext({
		messages: [
			{
				role: 'user',
				content: [{ type: 'text', text: 'input' }],
				timestamp: 0,
			},
		],
	})
	expect(() => fitAgentInput(context, 0, 512)).toThrow(/context window/)
})

test('fitAgentInput keeps a tool result whole while the window fits the conversation', () => {
	const context = normalizeContext({
		messages: [
			{
				role: 'toolResult',
				toolCallId: 'read',
				toolName: 'read_note',
				isError: false,
				content: [{ type: 'text', text: '证据'.repeat(500) }],
				timestamp: 0,
			},
		],
	})
	const fitted = fitAgentInput(context, 128_000, 4096)
	expect(fitted).not.toBeNull()
	expect(fitted?.context).toBe(context)
})

test('fitAgentInput clips a tool result that overflows the window allowance and marks the omission', () => {
	const context = normalizeContext({
		messages: [
			{
				role: 'toolResult',
				toolCallId: 'read',
				toolName: 'read_note',
				isError: false,
				content: [{ type: 'text', text: '证据'.repeat(20_000) }],
				timestamp: 0,
			},
		],
	})
	const fitted = fitAgentInput(context, 4096, 512)
	expect(fitted).not.toBeNull()
	const message = fitted?.context.messages[0]
	if (message?.role !== 'toolResult') throw new Error('expected a tool result')
	const text = message.content
		.filter((block) => block.type === 'text')
		.map((block) => (block.type === 'text' ? block.text : ''))
		.join('')
	// The clip is driven by the window allowance, not a fixed quota: the
	// remaining text plus the marker must fit the allowance of window 4096
	// minus the 512 reserve, and the omission stays visible to the model.
	expect(estimatedInputTokens(text)).toBeLessThanOrEqual(4096 - 512)
	expect(text).toContain('[context limited')
})

test('fitAgentInput replaces an omitted search_bible page with its retry instruction', () => {
	const context = normalizeContext({
		messages: [
			{
				role: 'toolResult',
				toolCallId: 'search',
				toolName: 'search_bible',
				isError: false,
				content: [{ type: 'text', text: '纸船'.repeat(20_000) }],
				timestamp: 0,
			},
		],
	})
	const fitted = fitAgentInput(context, 4096, 512)
	const message = fitted?.context.messages[0]
	if (message?.role !== 'toolResult') throw new Error('expected a tool result')
	const text = message.content[0]
	expect(text?.type).toBe('text')
	if (text?.type === 'text')
		expect(text.text).toContain(
			'Retry separately with the same cursor and a lower limit',
		)
})

test('fitAgentInput never splits tool-call pairs while shrinking results to the allowance', () => {
	const note = '证据'.repeat(500)
	const context = normalizeContext({
		messages: [
			{
				role: 'user',
				content: [{ type: 'text', text: 'investigate' }],
				timestamp: 0,
			},
			{
				role: 'toolResult',
				toolCallId: 'a',
				toolName: 'read_note',
				isError: false,
				content: [{ type: 'text', text: note }],
				timestamp: 1,
			},
			{
				role: 'toolResult',
				toolCallId: 'b',
				toolName: 'read_note',
				isError: false,
				content: [{ type: 'text', text: note }],
				timestamp: 2,
			},
		],
	})
	const fitted = fitAgentInput(context, 4096, 512)
	if (fitted) {
		const ids = fitted.context.messages
			.filter((message) => message.role === 'toolResult')
			.map((message) =>
				message.role === 'toolResult' ? message.toolCallId : '',
			)
		expect(ids.sort()).toEqual(['a', 'b'])
	}
})

test('boundedTextEnd never splits a surrogate pair', () => {
	// Spaces chunk the text so the token budget lands inside a chunk, where
	// the end could otherwise split the emoji's surrogate pair.
	const text = `ab ${'😀😀 '.repeat(50)}`
	const end = boundedTextEnd(text, 0, Number.POSITIVE_INFINITY, 8)
	expect(end).toBeGreaterThan(0)
	const sliced = text.slice(0, end)
	const last = sliced.charCodeAt(sliced.length - 1)
	// The slice ends either on a BMP character or after a complete surrogate
	// pair — never on a lone high surrogate.
	expect(last >= 0xd800 && last <= 0xdbff).toBe(false)
})

test('boundedTextEnd returns 0 when even the first chunk exceeds the token budget', () => {
	const end = boundedTextEnd('证据'.repeat(500), 0, Number.POSITIVE_INFINITY, 1)
	expect(end).toBe(0)
})

test('fitAgentInput errors instead of letting input eat into the reply reserve', () => {
	// A conversation whose measured input leaves less than the window-derived
	// reply reserve (reserve plus the estimator margin) must fail as
	// context_limit — never return a silently clamped near-zero output budget.
	// 证据 repeats tokenize densely, so the probe sizes below bracket the
	// boundary of window 4096 with a 512 reply reserve and its margin.
	const probe = (chars: number) =>
		fitAgentInput(
			normalizeContext({
				messages: [
					{
						role: 'user',
						content: [{ type: 'text', text: '证据'.repeat(chars) }],
						timestamp: 0,
					},
				],
			}),
			4096,
			512,
		)
	// Small enough to fit: the reply output is never clamped below the
	// window-derived reserve.
	const fitting = probe(500)
	expect(fitting).not.toBeNull()
	expect(fitting?.output).toBeGreaterThanOrEqual(reservedReplyTokens(4096, 512))
	// Large enough that the input plus the reply reserve overruns the window
	// and nothing shrinkable exists: an explicit miss, not a squeezed output.
	expect(probe(20_000)).toBeNull()
	// The margin zone in between never yields an output smaller than the
	// reserve: any non-null result keeps the full reply room.
	for (const chars of [1000, 1500, 2000, 2500, 3000]) {
		const fitted = probe(chars)
		if (fitted !== null)
			expect(fitted.output).toBeGreaterThanOrEqual(
				reservedReplyTokens(4096, 512),
			)
	}
})
