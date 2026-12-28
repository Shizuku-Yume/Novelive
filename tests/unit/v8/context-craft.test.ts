import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { projectFiles } from '@novelive/format/model'
import { assert, expect, it } from 'vitest'
import { presentCrewToolCall } from '../../../packages/creator/src/agent-runtime'
import { writerPreparationTools } from '../../../packages/creator/src/contract/writer'
import {
	assembleRoleSession,
	assembleRoleTools,
} from '../../../packages/creator/src/crew'
import { SourceIndex } from '../../../packages/creator/src/domain/source'
import {
	crewHarness,
	makeProject,
	volumeId,
} from '../../fixtures/crew-decisions'
import { kernelRequest, kernelSse, textSse } from '../../fixtures/kernel-sse'
import { workA as workId } from '../../fixtures/work-packages/series'

const examples = {
	foreshadowing: '钟锤已拆',
	viewpoint: '第三颗松果',
	adaptation: '我刚从桥上过来',
	continuity: '铜钥匙',
	combat: '第三块木板',
	emotion: '两副筷子',
	classics: '客至，主人避席',
	composition: '窗棂避开手指',
	expressions: '一侧眉梢微抬',
}

it('创作方法各有独立的示例与自检；无效选择不泄漏参数，查阅不改作品', async () => {
	const root = await mkdtemp(join(tmpdir(), 'nl-craft-'))
	const project = await makeProject(join(root, 'book'), workId, 1)
	try {
		const address = {
			role: 'writer',
			anchorKind: 'chapter',
			anchorId: 'ch-1',
		} as const
		const { sessionId } = project.store.createSession({
			...address,
			workId,
			title: '备料',
			origin: 'pipeline',
		})
		const context = {
			workId,
			project,
			volumeId,
			sessionId,
			sourceIndex: new SourceIndex(project.database),
		}
		const prep = assembleRoleSession({
			...address,
			context,
			allowedTools: writerPreparationTools,
		})
		const tool = prep.tools.find((t) => t.name === 'craft_read')
		assert.isDefined(tool)
		const disabled = assembleRoleSession({
			...address,
			context: {
				...context,
				roleSettings: { writer: { toolPermissions: { craft_read: false } } },
			},
			allowedTools: writerPreparationTools,
		})
		expect(disabled.tools.map((t) => t.name)).not.toContain('craft_read')
		expect(
			assembleRoleSession({ ...address, context, allowedTools: [] }).tools,
		).toEqual([])
		for (const role of [
			'producer',
			'archivist',
			'writer',
			'reviewer',
			'director',
			'painter',
			'art_supervisor',
		] as const)
			expect(assembleRoleTools(role, context).map((t) => t.name)).toContain(
				'craft_read',
			)
		const snapshot = async () => {
			const files = await readdir(project.root, {
				recursive: true,
				withFileTypes: true,
			})
			return Promise.all(
				files
					.filter(
						(file) =>
							file.isFile() && file.name !== `${projectFiles.database}-shm`,
					)
					.map(async (file) => [
						file.name,
						await readFile(join(file.parentPath, file.name)),
					]),
			)
		}
		const before = await snapshot()
		for (const [topic, example] of Object.entries(examples)) {
			const result = await tool.execute(topic, { topic })
			const text = JSON.stringify(result.content)
			expect(text).toMatch(/方法：.+示例（虚构）：.+自检：.+？/)
			expect(Object.values(examples).filter((e) => text.includes(e))).toEqual([
				example,
			])
			expect(prep.systemPrompt).not.toContain(example)
			expect(tool.description).not.toContain(example)
		}
		for (const topic of [
			'constructor',
			'raw_field',
			['emotion'],
			['combat', 'composition'],
			undefined,
		]) {
			const result = await tool.execute('invalid', { topic })
			expect(result.isError).toBe(true)
			const card = presentCrewToolCall(tool, { topic }, result, {
				status: 'error',
				toolCallId: 'invalid',
				toolName: tool.name,
			})
			expect(card.title).toBe('查阅创作方法')
			expect(card.summary).toContain('每次只查一种')
			expect(JSON.stringify(card)).not.toMatch(
				/craft_read|constructor|raw_field|combat|composition|emotion|topic/,
			)
		}
		expect(await snapshot()).toEqual(before)
	} finally {
		project.close()
		await rm(root, { recursive: true, force: true })
	}
})

it('普通任务提到创作主题不自动查阅，委派的子助手没有新增权限', async () => {
	const root = await mkdtemp(join(tmpdir(), 'nl-craft-child-'))
	const project = await makeProject(join(root, 'book'), workId, 1)
	const h = crewHarness(root, 'record', new Map([[workId, project]]), {
		offlineTurn: (n) =>
			n === 1
				? kernelSse('crew_delegate', {
						tasks: [{ task: '查找原文中的战斗场面', summary: '核对原作' }],
					})
				: textSse('原文没有战斗场面。'),
	})
	try {
		const { session } = await h.call('session.create', {
			workId,
			role: 'writer',
		})
		await h.call('session.send', {
			workId,
			sessionId: session.sessionId,
			text: '请委派助手查找战斗场面。',
		})
		await h.settled()
		const turns = h.requests.map((raw) => kernelRequest(JSON.parse(raw)))
		expect(turns).toHaveLength(3)
		expect(turns[0].tools).toContain('craft_read')
		expect(turns[1].tools).toContain('source_read')
		expect(turns[1].tools).not.toContain('craft_read')
		expect(turns[2].text).toContain('原文没有战斗场面。')
		for (const raw of h.requests) expect(raw).not.toContain(examples.combat)
	} finally {
		await h.shutdown()
		project.close()
		await rm(root, { recursive: true, force: true })
	}
})

it('只读委托按需查阅并展示方法，停用后下一轮不再提供，其他职务不受影响', async () => {
	const root = await mkdtemp(join(tmpdir(), 'nl-craft-turn-'))
	const project = await makeProject(join(root, 'book'), workId, 1)
	const h = crewHarness(root, 'record', new Map([[workId, project]]), {
		offlineTurn: (n) =>
			n === 1
				? kernelSse('craft_read', { topic: 'composition' })
				: textSse('先看递信的手。'),
	})
	try {
		const role = 'director'
		const { session } = await h.call('session.create', { workId, role })
		const address = { workId, sessionId: session.sessionId }
		const ask = async (text: string) => {
			await h.call('session.send', { ...address, text, authority: 'read_only' })
			await h.settled()
		}
		await ask('请查阅构图方法。')
		const [first, second] = h.requests.map((raw) =>
			kernelRequest(JSON.parse(raw)),
		)
		expect(first.tools).toContain('craft_read')
		for (const example of Object.values(examples))
			expect(h.requests[0]).not.toContain(example)
		expect(second.text).toContain(examples.composition)
		expect(second.text).not.toContain(examples.expressions)
		const { entries } = await h.call('session.get', address)
		const activity = entries.find((e) => e.activity)?.activity
		expect(activity).toMatchObject({
			kind: 'read',
			title: '查阅创作方法 · 构图',
			rows: [
				{ label: '方法' },
				{
					label: '虚构示例',
					value: expect.stringContaining(examples.composition),
				},
				{ label: '自检' },
			],
		})
		expect(JSON.stringify(activity)).not.toMatch(
			/craft_read|composition|topic|method|example|check/,
		)
		const { revision, tools } = await h.call('crew.roleSettings.get', {
			workId,
			role,
		})
		expect(tools.find((t) => t.name === 'craft_read')).toMatchObject({
			enabled: true,
			description: expect.stringContaining('创作方法'),
		})
		const updated = await h.call('crew.roleSettings.save', {
			workId,
			role,
			revision,
			patch: { toolPermissions: { craft_read: false } },
		})
		expect(updated.tools.find((t) => t.name === 'craft_read')).toMatchObject({
			enabled: false,
			source: 'work',
		})
		await ask('再看看表情差分。')
		expect(h.requests).toHaveLength(3)
		expect(kernelRequest(JSON.parse(h.requests[2])).tools).not.toContain(
			'craft_read',
		)
		const writer = await h.call('crew.roleSettings.get', {
			workId,
			role: 'writer',
		})
		expect(writer.tools.find((t) => t.name === 'craft_read')?.enabled).toBe(
			true,
		)
	} finally {
		await h.shutdown()
		project.close()
		await rm(root, { recursive: true, force: true })
	}
})
