import { obj, str } from '@earendil-works/pi-schema'
import { afterEach, expect, it, vi } from 'vitest'
import { runStructuredOutput } from '../../../packages/creator/src/agent-runtime'
import {
	buildTextModel,
	type TextConnection,
} from '../../../packages/creator/src/models'
import { runVisionStructured } from '../../../packages/creator/src/style-library/analysis/vision'
import { referencePng } from '../../fixtures/cassettes/style-library/images'
import { kernelRequest, kernelSse } from '../../fixtures/kernel-sse'

const connection: TextConnection = {
	baseUrl: 'https://relay.invalid/v1',
	apiKey: 'fixture',
	model: 'fixture-vision',
	format: 'openai-completions',
	compat: 'auto',
	contextWindow: 100_000,
	vision: true,
}

const options = {
	systemPrompt: '仔细看图。',
	userMessage: [
		{ type: 'text' as const, text: '画面是什么？' },
		{
			type: 'image' as const,
			mimeType: 'image/png',
			data: (await referencePng('continue-vision')).toString('base64'),
		},
	],
	toolName: 'submit_answer',
	toolDescription: '提交看图结果',
	outputSchema: obj({ answer: str() }),
}

afterEach(() => {
	vi.unstubAllEnvs()
	vi.unstubAllGlobals()
})

function interruptedReply() {
	const frame = new TextEncoder().encode(
		`data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: '未写完' } }] })}\n\n`,
	)
	return new Response(
		new ReadableStream({
			start(controller) {
				controller.enqueue(frame)
				setTimeout(
					() => controller.error(new Error('fixture response lost')),
					15,
				)
			},
		}),
		{ headers: { 'content-type': 'text/event-stream' } },
	)
}

it.each(['stable', 'cut', 'policy'] as const)(
	'standalone vision handles %s and records real usage once',
	async (kind) => {
		const responses =
			kind === 'cut'
				? [interruptedReply(), kernelSse('submit_answer', { answer: '白花' })]
				: kind === 'policy'
					? [
							new Response(
								JSON.stringify({
									error: {
										code: 'content_filter',
										message: 'fixture-private-value',
									},
								}),
								{ headers: { 'content-type': 'application/json' } },
							),
						]
					: [kernelSse('submit_answer', { answer: '白花' })]
		const requests: { key: string | null; body: string }[] = []
		vi.stubEnv('NL_REPLAY', undefined)
		vi.stubGlobal('fetch', async (_input: unknown, init?: RequestInit) => {
			requests.push({
				key: new Headers(init?.headers).get('idempotency-key'),
				body: String(init?.body),
			})
			const response = responses.shift()
			if (!response) throw new Error('fixture received extra request')
			return response
		})
		const text = vi.fn()
		const recordUsage = vi.fn(() => text)
		const result = await runVisionStructured({
			...options,
			connection,
			signal: new AbortController().signal,
			recordUsage,
		})
		expect(requests).toHaveLength(kind === 'cut' ? 2 : 1)
		expect(recordUsage).toHaveBeenCalledTimes(requests.length)
		expect(
			requests.every(
				({ key, body }) => key && body.includes('data:image/png;base64,'),
			),
		).toBe(true)
		expect(new Set(requests.map(({ key }) => key)).size).toBe(requests.length)
		if (kind === 'policy') {
			expect(result).toMatchObject({ status: 'policy_blocked' })
			expect(JSON.stringify(result)).not.toContain('fixture-private-value')
			expect(text).not.toHaveBeenCalled()
		} else {
			expect(result).toEqual({ status: 'ok', value: { answer: '白花' } })
			expect(text).toHaveBeenCalledExactlyOnceWith(
				expect.objectContaining({ inputTokens: 20, outputTokens: 7 }),
			)
		}
	},
)

it('replays only the interrupted request after a completed tool, with its result still in context', async () => {
	const execute = vi.fn(async () => ({
		content: [{ type: 'text' as const, text: '已读取资料' }],
		details: {},
	}))
	const tool = {
		name: 'read_fixture',
		label: '读取资料',
		description: '读取资料',
		parameters: obj({}),
		execute,
	}
	const toolResults: number[] = []
	const responses = [
		kernelSse('read_fixture', {}),
		interruptedReply(),
		new Response(
			(await kernelSse('submit_answer', { answer: '白花' }).text()).replace(
				'call_fixture',
				'call_final',
			),
			{ headers: { 'content-type': 'text/event-stream' } },
		),
	]
	const onRequestUsage = vi.fn()
	const result = await runStructuredOutput({
		...options,
		model: buildTextModel(connection),
		apiKey: connection.apiKey,
		extraTools: [tool],
		onRequestUsage,
		fetch: async (_input, init) => {
			toolResults.push(
				kernelRequest(JSON.parse(String(init?.body))).toolResults,
			)
			const response = responses.shift()
			if (!response) throw new Error('fixture received extra request')
			return response
		},
	})
	expect(execute).toHaveBeenCalledTimes(1)
	expect(toolResults).toEqual([0, 1, 1])
	expect(onRequestUsage).toHaveBeenCalledTimes(2)
	expect(result).toMatchObject({
		status: 'ok',
		usage: { input: 40, output: 14 },
	})
})
