import { assert, expect, it } from 'vitest'
import type { ModelProvider } from '../../../packages/creator/src/config'
import { textSse } from '../../fixtures/kernel-sse'
import { chapterId, workId } from '../../fixtures/v8-k6'
import { recorded, writerReply } from '../../fixtures/writer-runtime'

const direct = { providerId: 'relay', modelId: 'pen' }

function relay(baseUrl: string): ModelProvider {
	return {
		id: direct.providerId,
		name: '本地中转',
		baseUrl,
		apiKey: 'offline-only',
		format: 'openai-completions',
		compat: 'openai',
		models: [
			{
				id: 'pen',
				name: 'private-pen',
				kind: 'text',
				thinkingLevels: ['low', 'high', 'xhigh', 'max'],
			},
			{
				id: 'quick',
				name: 'private-quick',
				kind: 'text',
				maxOutputTokens: 8192,
			},
		],
	}
}

it('92 · 作品、快速和步骤分开取档；试写及生产两段按有效步骤请求', () =>
	recorded(
		async ({ call, requests, configure, start }) => {
			const current = await call('config.get', {})
			assert('models' in current)
			await call('config.update', {
				providers: [relay(current.models.fast.baseUrl)],
				assignments: {
					writing: { ...direct, thinkingLevel: 'low' },
					fast: { ...direct, modelId: 'quick', thinkingLevel: 'medium' },
				},
				production: {
					roleModels: { writer: 'writing' },
					roleFastModels: {
						writer: 'fast',
						painterVariant: { slot: 'fast', thinkingLevel: 'high' },
					},
				},
			})
			await configure()
			const target = { workId, role: 'writer' } as const
			const { revision } = await call('crew.roleSettings.get', target)
			await call('crew.roleSettings.save', {
				...target,
				revision,
				patch: {
					binding: { ...direct, thinkingLevel: 'max' },
					fastBinding: { slot: 'fast', thinkingLevel: 'low' },
				},
			})
			const {
				session: { sessionId },
			} = await call('session.open', {
				...target,
				anchorKind: 'chapter',
				anchorId: chapterId,
			})
			for (const fast of [false, true]) {
				await call('session.send', {
					workId,
					sessionId,
					text: fast ? '快速确认。' : '核对本章。',
					fast,
				})
				await expect
					.poll(
						async () =>
							(await call('session.get', { workId, sessionId })).entries.at(-1)
								?.text,
					)
					.toBe(fast ? '快速核对完成。' : '已核对本章。')
			}
			const plan = await call('workflow.get', { workId })
			await call('workflow.update', {
				workId,
				scopeKind: 'work',
				steps: plan.steps.map(({ stepId, role, enabled, gate }) => ({
					stepId,
					role,
					enabled,
					gate,
					modelBinding:
						stepId === 'chapter_write'
							? ({ slot: 'writing', thinkingLevel: 'xhigh' } as const)
							: null,
				})),
			})
			const table = await call('config.preflight', { workId })
			expect(table.roles.find((r) => r.role === 'writer')).toMatchObject({
				bindingSource: 'work',
				thinkingLevel: 'max',
				contextWindow: 262_144,
				maxOutputTokens: 65_536,
			})
			expect(
				table.roles.find((r) => r.role === 'painterVariant'),
			).toMatchObject({
				bindingSource: 'global',
				thinkingLevel: 'high',
				maxOutputTokens: 8192,
			})
			expect(
				table.steps?.find((r) => r.stepId === 'chapter_write'),
			).toMatchObject({
				bindingSource: 'step',
				thinkingLevel: 'xhigh',
				model: { id: 'private-pen' },
			})
			const trial = await call('writer.presets.test', {
				workId,
				chapterId,
				preset: {
					id: 'rain',
					name: '庭院',
					blocks: [],
					writerSettings: {
						style: '',
						constraints: '',
						replacements: [],
						sampling: { maxOutputTokens: 777 },
					},
				},
			})
			expect(trial.validation.ok).toBe(true)
			const result = await start()
			expect(result, JSON.stringify(result)).toMatchObject({ state: 'done' })
			const bodies = requests.map((r) => r.body)
			expect(bodies[0]).toMatchObject({
				model: 'private-pen',
				reasoning_effort: 'max',
				max_completion_tokens: 65_536,
			})
			expect(bodies[1]).toMatchObject({
				model: 'private-quick',
				reasoning_effort: 'low',
				max_completion_tokens: 8192,
			})
			expect(
				bodies.slice(2).find((b) => b.model === 'private-quick'),
			).toMatchObject({
				reasoning_effort: 'medium',
				max_completion_tokens: 8192,
			})
			const writes = bodies.slice(2).filter((b) => b.model === 'private-pen')
			expect(writes).toHaveLength(4)
			for (const b of writes)
				expect(b).toMatchObject({ reasoning_effort: 'xhigh' })
			expect(writes[1].max_completion_tokens).toBe(777)
		},
		(request, n) =>
			n <= 2
				? textSse(n === 1 ? '已核对本章。' : '快速核对完成。')
				: writerReply(request),
	))

it('92 · 连接测试走实际槽位和直绑请求；缩小能力、换模型后不带旧档', () =>
	recorded(async ({ call, requests }) => {
		const current = await call('config.get', {})
		assert('models' in current)
		const provider = relay(current.models.fast.baseUrl)
		await call('config.update', {
			providers: [provider],
			assignments: { main: { ...direct, thinkingLevel: 'xhigh' } },
			production: {
				roleModels: { writer: { slot: 'main', thinkingLevel: 'max' } },
			},
		})
		await call('model.testText', { slot: 'main' })
		await call('model.testText', { ...direct, thinkingLevel: 'max' })
		await call('model.testText', { slot: 'main', thinkingLevel: 'off' })
		provider.models[0].thinkingLevels = ['low']
		await call('config.update', { providers: [provider] })
		expect(await call('config.get', {})).toMatchObject({
			production: { roleModels: { writer: 'main' } },
		})
		await call('model.testText', { slot: 'main' })
		await call('config.update', {
			assignments: {
				main: { ...direct, modelId: 'quick', thinkingLevel: 'max' },
			},
		})
		await call('model.testText', { slot: 'main' })
		provider.models[1].thinkingLevels = []
		await call('config.update', { providers: [provider] })
		await call('model.testText', {
			...direct,
			modelId: 'quick',
			thinkingLevel: 'high',
		})
		const bodies = requests.map((r) => r.body)
		expect(bodies).toHaveLength(6)
		expect(bodies[0]).toMatchObject({
			model: 'private-pen',
			reasoning_effort: 'xhigh',
		})
		expect(bodies[1]).toMatchObject({
			model: 'private-pen',
			reasoning_effort: 'max',
		})
		for (const b of bodies.slice(2))
			expect(b).not.toHaveProperty('reasoning_effort')
		expect(bodies[4].model).toBe('private-quick')
	}))
