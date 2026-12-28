import { randomUUID } from 'node:crypto'
import { assert, expect, it } from 'vitest'
import { createRoleContextTransform } from '../../../packages/creator/src/agent-runtime'
import { bindTurnAuthority } from '../../../packages/creator/src/crew/roles'
import {
	createRulesTools,
	createWorkflowTools,
} from '../../../packages/creator/src/crew/tools'
import {
	answeredDecision,
	oralDecision,
} from '../../../packages/creator/src/domain/decisions'
import type {
	CrewRole,
	DomainProject,
} from '../../../packages/creator/src/domain/project'
import {
	bindDecision,
	replayScenario,
	volumeId,
} from '../../fixtures/crew-decisions'
import { workB, workA as workId } from '../../fixtures/work-packages/series'

function member(project: DomainProject, role: CrewRole) {
	const { sessionId } = project.store.createSession({
		workId,
		role,
		anchorKind: 'work',
		anchorId: workId,
		title: role,
		origin: 'user',
	})
	const context = { project, workId, sessionId, role, volumeId }
	const tools = createRulesTools(context)
	const write = tools.find((t) => t.name === 'rules_write')
	const list = tools.find((t) => t.name === 'rules_list')
	assert(write && list)
	return { context, write, list }
}

it('W3 · 规则建议不暂停制作，只有卡片采纳后才进入对应作品、职务和章节的下一轮输入', async () => {
	await replayScenario(async (h, project, other) => {
		const { context, write } = member(project, 'writer')
		const { sessionId } = context
		const text = '两人独处时改用小名。'
		const example = '阿雨，伞借你。'
		const suggestion = { action: 'add', scopeChapterId: 'ch-1', text, example }
		const input = async (
			role: CrewRole,
			chapterId?: string,
			book = project,
		) => {
			const transform = createRoleContextTransform({
				project: book,
				workId: book === project ? workId : workB,
				role,
				sessionId,
				chapterId,
			})
			return JSON.stringify(
				await transform([
					{ role: 'system', content: '本轮任务', timestamp: 1 },
				]),
			)
		}
		project.store.updateSessionStatus(sessionId, 'running')
		const first = await write.execute('rule-1', suggestion)
		expect(first.isError).toBeFalsy()
		expect(first.terminate).toBeFalsy()
		expect(project.store.getSession(sessionId)?.status).toBe('running')
		const item = await h.item()
		expect(item.blockingScope).toBe('none')
		const { proposals } = await h.call('session.get', { workId, sessionId })
		expect(proposals[0]).toMatchObject({
			status: 'pending',
			actionKind: 'rules.write',
			fields: expect.arrayContaining([
				{ label: '规则内容', value: text },
				{ label: '示例', value: example },
				{ label: '作品', value: project.store.getWork(workId)?.title },
				{ label: '适用职务', value: '编剧' },
				{ label: '适用章节', value: expect.stringContaining('雨中庭院 1') },
			]),
		})
		expect(project.store.listRoleRules(workId)).toEqual([])
		expect(await input('writer', 'ch-1')).not.toContain(text)
		const denied = {
			...bindDecision(item.decisionRef),
			decision: 'reject' as const,
		}
		const rejected = await h.call('session.proposal.resolve', denied)
		expect(rejected.receipt).toMatchObject({
			status: 'rejected',
			writes: [],
			executionIds: [],
		})
		await expect(
			h.call('session.proposal.resolve', bindDecision(item.decisionRef)),
		).rejects.toThrow()
		expect(await input('writer', 'ch-1')).not.toContain(text)
		await write.execute('rule-2', suggestion)
		const { decisionRef: ref } = await h.item()
		const command = bindDecision(ref)
		for (const patch of [
			{ expectedRevision: 42 },
			{ selection: { publicationId: 'other' } },
			{ workId: workB },
			{ target: { ...ref.target, id: 'other' } },
		])
			await expect(
				h.call('session.proposal.resolve', { ...command, ...patch }),
			).rejects.toThrow()
		expect(project.store.listRoleRules(workId)).toEqual([])
		const [approved, duplicate] = await Promise.all([
			h.call('session.proposal.resolve', command),
			h.call('session.proposal.resolve', bindDecision(ref)),
		])
		expect(approved.receipt).toMatchObject({
			decisionId: command.decisionId,
			status: 'executed',
			executionIds: [],
			writes: [{ kind: 'rule', id: ref.target.id }],
		})
		expect(duplicate.receipt.decisionId).toBe(approved.receipt.decisionId)
		expect(project.store.listRoleRules(workId)).toEqual([
			expect.objectContaining({
				ruleId: ref.target.id,
				text,
				scopeChapterId: 'ch-1',
				sourceSessionId: sessionId,
			}),
		])
		expect(await input('writer', 'ch-1')).toContain(text)
		expect(await input('writer', 'ch-1')).not.toContain(example)
		expect(await input('writer', 'ch-2')).not.toContain(text)
		expect(await input('writer')).not.toContain(text)
		expect(await input('producer', 'ch-1')).not.toContain(text)
		expect(await input('writer', 'ch-1', other)).not.toContain(text)
	})
})

it('W3 · 编辑、启停和删除以原规则快照为准，旧建议只能拒绝，重复采纳不再写入', async () => {
	await replayScenario(async (h, project) => {
		const { write } = member(project, 'writer')
		const original = project.store.addRoleRule({
			workId,
			role: 'writer',
			text: '用敬称。',
			scopeChapterId: 'ch-1',
		})
		const { ruleId } = original
		const propose = async (action: string, patch = {}) => {
			const result = await write.execute(randomUUID(), {
				action,
				ruleId,
				...patch,
			})
			expect(result.isError).toBeFalsy()
			return bindDecision((await h.item()).decisionRef)
		}
		const update = await propose('update', {
			text: '改用昵称。',
			scopeChapterId: null,
		})
		expect(project.store.listRoleRules(workId)).toEqual([original])
		await h.call('session.proposal.resolve', update)
		const updated = { ...original, text: '改用昵称。', scopeChapterId: null }
		expect(project.store.listRoleRules(workId)).toEqual([updated])
		const toggle = await propose('toggle')
		expect(project.store.listRoleRules(workId)).toEqual([updated])
		await h.call('session.proposal.resolve', toggle)
		await h.call('session.proposal.resolve', {
			...toggle,
			decisionId: randomUUID(),
		})
		expect(project.store.listRoleRules(workId)).toEqual([
			{ ...updated, enabled: false },
		])
		const stale = await propose('remove')
		await h.call('crew.rules.update', { workId, ruleId, text: '保留称谓。' })
		await expect(h.call('session.proposal.resolve', stale)).rejects.toThrow()
		expect(
			(
				await h.call('session.proposal.resolve', {
					...stale,
					decision: 'reject',
				})
			).receipt.writes,
		).toEqual([])
		const remove = await propose('remove')
		expect(project.store.listRoleRules(workId)[0].text).toBe('保留称谓。')
		await h.call('session.proposal.resolve', remove)
		expect(project.store.listRoleRules(workId)).toEqual([])
	})
})

it('W3 · 不得隐式跨职务操作、突破选区、代点确认或用口头消息放行', async () => {
	await replayScenario(async (h, project) => {
		const writer = member(project, 'writer')
		const producer = member(project, 'producer')
		const { ruleId } = project.store.addRoleRule({
			workId,
			role: 'writer',
			text: '保留停顿。',
		})
		const remove = { action: 'remove', ruleId }
		const add = { action: 'add', text: '改用敬称。' }
		for (const tool of [producer.write, member(project, 'director').write])
			expect((await tool.execute('implicit', remove)).isError).toBe(true)
		expect(
			(await writer.write.execute('all', { ...add, targetRole: 'all' }))
				.isError,
		).toBe(true)
		expect(
			(
				await writer.write.execute('chapter', {
					...add,
					scopeChapterId: 'absent',
				})
			).isError,
		).toBe(true)
		expect(
			(await writer.list.execute('read', { role: 'director' })).isError,
		).toBe(true)
		const restricted = bindTurnAuthority(writer.write, {
			current: {
				authority: 'selected_lines',
				entryId: 'e',
				chapterId: 'ch-1',
				sceneId: 's',
				lineIds: ['line'],
				revision: 1,
			},
		})
		expect((await restricted.execute('restricted', add)).isError).toBe(true)
		expect(project.store.listProposals(workId, { status: 'pending' })).toEqual(
			[],
		)
		await producer.write.execute('explicit', {
			...remove,
			targetRole: 'writer',
		})
		const { decisionRef, sessionId } = await h.item()
		const { proposalId } = decisionRef
		expect(
			oralDecision(project, workId, sessionId, decisionRef, '同意'),
		).toBeUndefined()
		expect(
			answeredDecision(project, workId, { proposalId, action: 'approve' }),
		).toBeUndefined()
		const control = createWorkflowTools({
			...producer.context,
			controlHooks: {
				onAnswer: async () => {
					throw new Error('模型不能代点规则卡')
				},
			},
		}).find((t) => t.name === 'workflow_control')
		assert(control)
		expect(
			(await control.execute('approve', { action: 'approve', proposalId }))
				.isError,
		).toBe(true)
		expect(project.store.getProposal(proposalId)?.status).toBe('pending')
		expect(project.store.listRoleRules(workId)[0].ruleId).toBe(ruleId)
	})
})
