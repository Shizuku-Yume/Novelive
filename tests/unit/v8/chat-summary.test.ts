import { assert, expect, it } from 'vitest'
import { workA as workId } from '../../fixtures/work-packages/series'
import { recorded } from '../../fixtures/writer-runtime'

it.each(['reasoning_content', 'reasoning_details', 'responses'] as const)(
	'%s：直聊只展示模型公开的摘要，不转发原始推理和回放数据',
	async (channel) => {
		const responses = channel === 'responses'
		const format = responses ? 'openai-responses' : 'openai-completions'
		const delta = {
			reasoning_content:
				channel === 'reasoning_content'
					? '核对 p0001。\n\n等待 chapter_paint 完成。'
					: 'secret',
			reasoning_details:
				channel === 'reasoning_details'
					? [
							{ type: 'reasoning.text', text: 'secret', signature: 'secret' },
							{ type: 'reasoning.summary', summary: '核对' },
							{ type: 'reasoning.summary', summary: ' p0001。' },
							{ type: 'reasoning.encrypted', data: 'secret' },
						]
					: undefined,
			content: '已核对。',
		}
		const reasoning = {
			type: 'reasoning',
			id: 'rs_secret',
			encrypted_content: 'secret',
			content: [{ type: 'reasoning_text', text: 'secret' }],
			summary: [
				{ type: 'summary_text', text: '核对 p0001。' },
				{ type: 'summary_text', text: '参考 /tmp/secret' },
				{ type: 'summary_text', text: 'sk-secret' },
				{ type: 'summary_text', text: '{"args":"secret"}' },
			],
		}
		const message = {
			type: 'message',
			id: 'msg_secret',
			role: 'assistant',
			content: [{ type: 'output_text', text: '已核对。', annotations: [] }],
		}
		const events = responses
			? [
					{
						type: 'response.output_item.added',
						output_index: 0,
						item: { type: 'reasoning' },
					},
					{
						type: 'response.reasoning_text.delta',
						output_index: 0,
						delta: 'secret',
					},
					{
						type: 'response.output_item.done',
						output_index: 0,
						item: reasoning,
					},
					{ type: 'response.output_item.done', output_index: 1, item: message },
					{
						type: 'response.completed',
						response: { status: 'completed', output: [reasoning, message] },
					},
				]
			: [{ choices: [{ index: 0, delta, finish_reason: 'stop' }] }]
		await recorded(
			async ({ call, events: live, requests, project }) => {
				const current = await call('config.get', {})
				assert('models' in current)
				await call('config.update', {
					providers: [
						{
							id: 'relay',
							name: '离线',
							format,
							compat: 'openai',
							baseUrl: current.models.fast.baseUrl,
							apiKey: 'offline-only',
							models: [{ id: 'pen', name: 'private-pen', kind: 'text' }],
						},
					],
					assignments: {
						main: {
							providerId: 'relay',
							modelId: 'pen',
							thinkingLevel: responses ? 'high' : undefined,
						},
					},
				})
				const {
					session: { sessionId },
				} = await call('session.open', {
					workId,
					role: 'producer',
					anchorKind: 'work',
					anchorId: workId,
				})
				await call('session.send', { workId, sessionId, text: '请核对原文。' })
				const read = async () =>
					(await call('session.get', { workId, sessionId })).entries.at(-1)
				await expect.poll(read).toMatchObject({ text: '已核对。' })
				const entry = await read()
				expect(entry?.thinkingSummary).toContain('核对 第 1 段。')
				if (channel === 'reasoning_content') {
					expect(entry?.thinkingSummary).toContain('完成。')
					expect(entry?.thinkingSummary).not.toContain('chapter_paint')
				}
				expect(JSON.stringify([entry, live])).not.toContain('secret')
				expect(requests.map((r) => r.path)).toEqual([
					responses ? '/v1/responses' : '/v1/chat/completions',
				])
				if (responses)
					expect(requests[0].body).toMatchObject({
						reasoning: { effort: 'high', summary: 'auto' },
					})
				else expect(requests[0].body).not.toHaveProperty('reasoning_effort')

				if (channel !== 'reasoning_content') return
				const hidden = { type: 'thinking', thinking: 'secret' }
				project.store.appendSessionEntry({
					sessionId,
					kind: 'message',
					actor: 'producer',
					focus: null,
					content: {
						format: 'pi-message-v1',
						thinkingDurationMs: 1200,
						message: {
							role: 'assistant',
							api: format,
							content: [
								hidden,
								{ ...hidden, thinkingSignature: 'reasoning' },
								{
									...hidden,
									thinkingSignature: 'reasoning_content',
									redacted: true,
								},
								{
									...hidden,
									thinkingSignature: 'reasoning_content',
									thinking: '{"args":"secret"}',
								},
							],
						},
					},
				})
				const old = await read()
				expect(old?.thinkingDurationMs).toBe(1200)
				expect(old).not.toHaveProperty('thinkingSummary')
			},
			() =>
				new Response(
					events.map((e) => `data: ${JSON.stringify(e)}\n\n`).join(''),
					{ headers: { 'content-type': 'text/event-stream' } },
				),
		)
	},
)
