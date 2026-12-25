import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { assert, expect, it } from 'vitest'
import { resolveCrewAlertDeepLink } from '../../../apps/desktop/src/main/notifications/deep-links'
import {
	notificationPolicy,
	readNotificationPreferences,
} from '../../../apps/desktop/src/main/notifications/preferences'
import { crewAlertEvent } from '../../../packages/creator/src/contract/alerts'
import { finishItem } from '../../../packages/creator/src/domain/items'
import type { DomainProject } from '../../../packages/creator/src/domain/project'
import {
	bindDecision,
	crewHarness,
	makeProject,
} from '../../fixtures/crew-decisions'
import { chapterId, workId } from '../../fixtures/v8-k6'
import { workB } from '../../fixtures/work-packages/series'
import { recorded, writerReply } from '../../fixtures/writer-runtime'

it('C25 S45 R:626 · 真实门禁、首章可玩、全量已读、完成后再投递和过期快照', () =>
	recorded(async ({ configure, start, call, project, events }) => {
		await configure({ gate: true })
		const result = await start()
		const list = await call('crew.alerts', {})
		expect(list.groups, JSON.stringify([result, list])).toHaveLength(1)
		const group = list.groups[0]
		expect(group).toMatchObject({ workId, pendingCount: 1, unreadCount: 2 })
		const [gate] = group.pending,
			[play] = group.processed
		expect(play).toMatchObject({
			kind: 'chapter_ready',
			status: 'published',
			chapterId,
			route: { view: 'play', chapterId },
		})
		expect(gate).toMatchObject({
			kind: 'confirm',
			stepId: 'ch1_playtest',
			status: 'pending',
			route: { workId, itemId: gate.itemId },
		})
		const gateKey = { workId, alertId: gate.alertId }
		expect(await call('crew.alert.resolve', gateKey)).toEqual({
			status: 'pending',
			route: gate.route,
		})
		await expect(
			call('crew.alert.resolve', { ...gateKey, workId: workB }),
		).rejects.toBeDefined()
		const page = await call('crew.alerts', { limit: 1 })
		expect(page.unreadCount).toBe(2)
		assert(page.nextCursor, '每页一条时应存在第二条通知')
		expect(
			(await call('crew.alerts', { limit: 1, cursor: page.nextCursor }))
				.nextCursor,
		).toBeNull()
		const notices = events.filter((e) => e.type === 'crew.alert')
		expect(notices).toHaveLength(2)
		for (const event of notices) {
			expect(crewAlertEvent.check(event)).toBe(true)
			const payload = event.payload
			const url = new URL(
				resolveCrewAlertDeepLink(payload),
				'https://offline.invalid',
			)
			expect(url.pathname).toBe(
				'/work/' +
					workId +
					(payload.kind === 'chapter_ready' ? '/play' : '/crew'),
			)
			expect(url.searchParams.get('item')).toBe(payload.itemId ?? null)
			expect(url.searchParams.get('alert')).toBe(payload.alertId)
			const target = url.searchParams.get('target')
			assert.isNotNull(target, '通知深链缺少目标')
			expect(JSON.parse(target)).toEqual(payload.route)
			expect(() =>
				resolveCrewAlertDeepLink({ ...payload, workId: workB }),
			).toThrow()
		}
		expect(await call('crew.alert.read', { all: true })).toEqual({ updated: 2 })
		expect(await call('crew.alert.read', gateKey)).toEqual({ updated: 0 })
		expect((await call('crew.alerts', {})).groups[0]).toMatchObject({
			unreadCount: 0,
			pendingCount: 1,
		})
		const item = (await call('crew.items', { workId })).items.find(
			(i) => i.itemId === gate.itemId,
		)
		assert(
			item?.decisionRef?.decisionKind === 'playtest',
			'确认通知须指向试玩决定',
		)
		assert(play.route.publicationRef, '首章就绪通知须指向具体发布')
		await call(
			'session.proposal.resolve',
			bindDecision(item.decisionRef, {
				publicationId: play.route.publicationRef.publicationId,
			}),
		)
		await expect
			.poll(async () => (await call('crew.queue', {})).activeWorkId, {
				timeout: 10000,
			})
			.toBeNull()
		const after = await call('crew.alerts', { workId })
		expect(after.groups[0], JSON.stringify(after)).toMatchObject({
			pendingCount: 0,
			unreadCount: 1,
		})
		expect(
			after.groups[0].processed.find((r) => r.kind === 'work_done'),
		).toMatchObject({ readAt: null, status: 'published' })
		expect(await call('crew.alert.resolve', gateKey)).toMatchObject({
			status: 'resolved',
			route: { view: 'result', itemId: gate.itemId },
		})
		project.store.updateChapterStatus(workId, chapterId, 'pending', {
			published: false,
			bumpRevision: true,
		})
		expect(
			await call('crew.alert.resolve', { workId, alertId: play.alertId }),
		).toMatchObject({ status: 'expired', route: { view: 'result' } })
		expect(
			project.database
				.prepare('PRAGMA table_info(crew_alert)')
				.all()
				.map((r) => r.name),
		).not.toContain('status')
	}))

it('C26 · Desktop 在每次发送前读取四类开关和声音设置，站内通知不跟着消失', () =>
	recorded(async ({ configure, start, call, dataDir }) => {
		await configure()
		await start()
		for (const [kind, switchKey] of [
			['chapter_ready', 'chapterReady'],
			['work_done', 'workDone'],
			['confirm', 'confirm'],
			['attention', 'attention'],
		] as const) {
			await call('config.update', {
				notifications: { [switchKey]: false, sound: false },
			})
			expect(
				notificationPolicy(kind, readNotificationPreferences(dataDir)),
			).toEqual({ enabled: false, silent: true })
			await call('config.update', {
				notifications: { [switchKey]: true, sound: true },
			})
			expect(
				notificationPolicy(kind, readNotificationPreferences(dataDir)),
			).toEqual({ enabled: true, silent: false })
		}
		expect((await call('crew.alerts', {})).unreadCount).toBe(2)
	}))

it('C25 · 投回的决定只显示该次取消结果，不能打开新决定', () =>
	recorded(async ({ configure, start, call }) => {
		await configure({ outline: true })
		await start()
		const [gate] = (await call('crew.alerts', { workId })).groups[0].pending
		const item = (await call('crew.items', { workId })).items.find(
			(i) => i.itemId === gate.itemId,
		)
		assert(item?.decisionRef, '退回前通知应能定位原决定')
		expect(item.decisionRef.proposalId).toBe(gate.proposalId)
		await call('session.proposal.resolve', {
			...bindDecision(item.decisionRef),
			decision: 'reject',
			reason: '退回首章',
		})
		const key = { workId, alertId: gate.alertId }
		const result = await call('crew.alert.resolve', key)
		expect(result).toMatchObject({
			status: 'cancelled',
			route: {
				view: 'result',
				itemId: gate.itemId,
				proposalId: gate.proposalId,
			},
		})
		expect(result.resultRoute).toBeUndefined()
		const closed = (
			await call('crew.alerts', { workId })
		).groups[0].processed.find((a) => a.alertId === gate.alertId)
		expect(closed?.readAt).toBeNull()
		expect(await call('crew.alert.read', key)).toEqual({ updated: 1 })
		expect((await call('crew.alert.resolve', key)).status).toBe('cancelled')
	}))

it('下游编剧请求中断时定位实际责任会话与具体章，不固定跳制片', () =>
	recorded(
		async ({ call, project, events, configure, start }) => {
			await configure()
			const result = await start()
			expect(result).toMatchObject({ state: 'needs_attention' })
			const writer = project.store.findSessionByAnchor(
				workId,
				'writer',
				'chapter',
				chapterId,
			)
			assert(writer, '中断后应保留本章编剧会话')
			const { sessionId } = writer
			const items = await call('crew.items', { workId })
			const group = (await call('crew.alerts', { workId })).groups[0]
			expect(group, JSON.stringify(items)).toBeDefined()
			const row = group.pending.find((a) => a.sessionId === sessionId)
			assert(row?.itemId, '中断通知必须指向编剧待办')
			expect(row).toMatchObject({
				kind: 'attention',
				role: 'writer',
				chapterId,
				route: { sessionId, workId, role: 'writer', chapterId },
			})
			expect(items.items.some((i) => i.itemId === row.itemId)).toBe(true)
			expect(row.route.cardId).toBeTruthy()
			expect(
				project.store
					.listSessionEntries(sessionId)
					.some(
						(e) =>
							e.kind === 'card' &&
							(e.content.card as { cardId?: string }).cardId ===
								row.route.cardId,
					),
			).toBe(true)
			finishItem(project, workId, row.itemId, 'superseded', {
				workId: workB,
				view: 'review',
			})
			expect(
				await call('crew.alert.resolve', { workId, alertId: row.alertId }),
			).toEqual({
				status: 'superseded',
				route: { workId, view: 'result', itemId: row.itemId },
			})
			expect(
				events.filter(
					(e) => e.type === 'crew.alert' && e.payload.alertId === row.alertId,
				),
			).toHaveLength(1)
		},
		(r) =>
			r.body.tools
				? writerReply(r)
				: Response.json({ error: { message: '暂时中断' } }, { status: 503 }),
	))

it('书库里有作品的文件夹已不在时，其它作品照常打开', async () => {
	const root = await mkdtemp(join(tmpdir(), 'novelive-gone-'))
	const project = await makeProject(join(root, 'a'))
	const gone = { root: join(root, 'gone') } as DomainProject
	const h = crewHarness(
		root,
		'record',
		new Map([
			[workB, gone],
			[workId, project],
		]),
	)
	try {
		expect((await h.call('crew.items', { workId })).items).toEqual([])
		expect((await h.call('crew.alerts', {})).groups).toEqual([])
		await expect(h.call('crew.alerts', { workId: workB })).rejects.toBeDefined()
	} finally {
		await h.shutdown()
		project.close()
		await rm(root, { recursive: true, force: true })
	}
})
