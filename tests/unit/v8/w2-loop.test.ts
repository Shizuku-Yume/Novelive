import { createHash } from 'node:crypto'
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { buffer } from 'node:stream/consumers'
import { formatVersion, projectFiles } from '@novelive/format/model'
import { openPackage } from '@novelive/format/package/codec'
import { emptyStage } from '@novelive/format/playback'
import { assert, expect, it, vi } from 'vitest'
import { FileProgressStore } from '../../../apps/desktop/src/save-data'
import { packageProgressId } from '../../../apps/desktop/src/save-data/package-writes'
import type { CommandInput } from '../../../packages/creator/src/contract'
import {
	getAttempt,
	registerPainterCandidate,
} from '../../../packages/creator/src/domain'
import { DomainProject } from '../../../packages/creator/src/domain/project'
import { publishChapter } from '../../../packages/creator/src/domain/publication'
import { replaceMarkSuggestions } from '../../../packages/creator/src/domain/script'
import { indexImportedSource } from '../../../packages/creator/src/domain/source'
import { Project } from '../../../packages/creator/src/project'
import { requestIdentity } from '../../../packages/creator/src/replay/identity'
import { InstalledPackages } from '../../../packages/creator/src/share/installed'
import {
	exportProject,
	previewExport,
} from '../../../packages/creator/src/share/project'
import { startW4OfflineModelServer } from '../../e2e/support/agent-crew-w4-mock-server'
import {
	connection,
	directory,
	e2eGeneratedDescription,
	e2eTrialInputPrompt,
	e2eUserDescription,
	imageModel,
	runnerReferenceKeys,
} from '../../fixtures/cassettes/style-library/fixture'
import { referencePng } from '../../fixtures/cassettes/style-library/images'
import { visionFor } from '../../fixtures/cassettes/style-library/provider'
import {
	bindDecision,
	crewHarness,
	type Harness,
	isProducerUpdate,
	makeProject,
	prepareVisualResult,
	producerUpdateSse,
	replayScenario,
} from '../../fixtures/crew-decisions'
import { kernelSse, textSse } from '../../fixtures/kernel-sse'
import { journeyEpub, journeyTitle } from '../../fixtures/source/polish-journey'
import { tempdir } from '../../fixtures/tempdir'
import { createTestCipher } from '../../fixtures/test-cipher'
import {
	adoptStyledCharacter,
	artTransport,
	assistant,
	chapterId,
	failure,
	pending,
	picture,
	plan,
	ref,
	scene,
	sceneId,
	start,
	upload,
	volumeId,
	workId,
} from '../../fixtures/v8-k6'
import type { Call } from '../../fixtures/v8-w2/recording'
import {
	acceptVisual,
	capture,
	checkRequests,
	checkWriter,
	configure,
	creator,
	nextGate,
	preset,
	published,
	type Sent,
	textDispatch,
} from '../../fixtures/v8-w2/recording'
import { workB } from '../../fixtures/work-packages/series'
import { recorded, writerReply } from '../../fixtures/writer-runtime'

// Use W4’s painter and supervisor as dispatched. Only the writer needs a
// story-specific heading and three paragraphs for this source.
async function offlineReply(
	request: Request,
	sent: Sent[],
	upstream: typeof fetch,
) {
	const wire = await capture(request)
	sent.push(wire)
	if (isProducerUpdate(wire.system ?? '')) return producerUpdateSse()
	if (wire.kind === 'text') {
		if (wire.system?.includes('# 编剧（Writer）') && !wire.tools) {
			return textSse(
				'scene 暮雨石桥\nsource p0001-p0004\n\n: 细雨中，一只纸船从桥下漂过。 #0001\nalice: “纸船快漂远了。” #0002\nalice: “我们顺着岸边走吧。” #0003',
			)
		}
	}
	return upstream(request)
}

it('W2：从原书到首章发布，目录和插图分别批准、画风与造型、两轮编剧及完整制作', async () => {
	const root = await mkdtemp(join(tmpdir(), 'w2-'))
	const record = process.env.NL_REPLAY === 'record'
	const server = record ? await startW4OfflineModelServer() : undefined
	const upstream = globalThis.fetch
	const sent: Sent[] = []
	try {
		vi.stubEnv(
			'NL_CASSETTE_DIR',
			record ? join(root, 'recording') : 'tests/fixtures/v8-w2',
		)
		vi.stubEnv('NL_REPLAY_REBIND_IDS', '1')
		vi.stubEnv('NL_REPLAY', record ? 'record' : 'strict')
		vi.stubGlobal('fetch', (input: RequestInfo | URL, init?: RequestInit) => {
			const req = new Request(input, init)
			if (!server || new URL(req.url).origin !== server.baseUrl)
				throw new Error('离线回放禁止外部请求。')
			return offlineReply(req, sent, upstream)
		})
		await using host = creator(join(root, 'application'))
		const { call } = host
		await configure(
			call,
			(server?.baseUrl ?? 'https://offline.invalid') + '/v1',
			'offline-w2',
		)
		const sourcePath = join(root, 'journey.epub')
		await writeFile(sourcePath, await journeyEpub())
		const book = await call('import.file', {
			sourcePath,
			title: journeyTitle,
			folder: root,
		})
		if (book.status !== 'ready') throw new Error('原书尚未建档。')
		const { workId } = book
		await call('workflow.applyPreset', { workId, preset: 'default' })
		await call('crew.start', { workId })
		const outline = await nextGate(call, workId)
		expect(outline.decisionRef.decisionKind).toBe('outline')
		const { baseRevisions, chapters } = await call('workflow.outline.get', {
			workId,
		})
		expect(chapters).toHaveLength(2)
		const selection = {
			baseRevisions,
			participation: [
				{
					workId,
					chapterId: chapters[1].chapterId,
					participatesInAdaptation: false,
				},
			],
		}
		await call('workflow.outline.draft', {
			workId,
			itemId: outline.itemId,
			selection,
		})
		assert(outline.sessionId, '口头确认应发到目录门禁所在的会话')
		const spoken = {
			workId,
			sessionId: outline.sessionId,
			decisionRef: outline.decisionRef,
			text: '确认',
		}
		const first = await call('session.send', spoken)
		const again = await call(
			'session.proposal.resolve',
			bindDecision(outline.decisionRef, selection),
		)
		expect(again.receipt.acceptedSelection).toEqual(selection)
		expect(await call('session.send', spoken)).toEqual(first)
		const revised = await call('workflow.outline.get', { workId })
		expect(revised.adaptationCount).toBe(1)
		expect(revised.playerChapterIds).toEqual([chapters[0].chapterId])
		const images = await nextGate(call, workId)
		expect(images.decisionRef.decisionKind).toBe('screen_illustrations')
		expect(images.itemId).toBe(outline.itemId)
		const list =
			(await call('canvas.get', { workId, itemId: images.itemId }))
				.illustrations ?? []
		expect(list).toHaveLength(2)
		const illustrations = list.map(({ illustrationId }, i) => ({
			illustrationId,
			keep: i === 0,
			category: '角色',
			note: i === 0 ? '保留造型参考' : '装饰',
			use: i === 0 ? '参考' : '不采用',
		}))
		await call(
			'session.proposal.resolve',
			bindDecision(images.decisionRef, { illustrations }),
		)
		const screened = await call('canvas.get', { workId, kind: 'illustrations' })
		expect(screened.illustrations?.map((i) => [i.keep, i.screenedBy])).toEqual([
			[true, 'user'],
			[false, 'user'],
		])
		const styleGate = await nextGate(call, workId)
		const beforeStyle = await call('bibleAssets.list', {
			workId,
			domain: 'character',
		})
		expect(beforeStyle.bible.character).toContainEqual(
			expect.objectContaining({ id: 'alice', major: true }),
		)
		expect(beforeStyle.assets).toHaveLength(0)
		const style = await acceptVisual(call, styleGate)
		expect(style.kind).toBe('style')
		const outfitGate = await nextGate(call, workId)
		expect(outfitGate.decisionRef.decisionKind).toBe('choose_outfit')
		expect(outfitGate.itemId).toBe(styleGate.itemId)
		const pending = await call('bibleAssets.list', {
			workId,
			domain: 'character',
		})
		expect(pending.assets).toMatchObject([
			{ assetId: 'alice/casual/neutral', status: 'pending', pendingCount: 1 },
		])
		expect(pending.assets[0].currentContent).toBeFalsy()
		expect(
			(await call('usage.list', { workId })).records.some(
				(r) => r.usage.role === 'writer',
			),
		).toBe(false)
		const outfit = await acceptVisual(call, outfitGate)
		expect(outfit).toMatchObject({
			characterId: 'alice',
			outfitId: 'casual',
			target: { id: 'alice/casual/neutral' },
		})
		expect(outfit.styleRef?.contentId).toBe(style.target.contentRef?.contentId)
		expect(outfit.kind).toBe('outfit')
		expect(outfit.partId).not.toBe(style.partId)
		const player = await published(call, await nextGate(call, workId))
		expect(player.script).toContain('细雨音中')
		expect(player.script).not.toContain('雨音音')
		const board = await call('crew.chapters', { workId })
		expect(board.rows).toMatchObject([
			{ chapterId: chapters[0].chapterId, published: true, playable: true },
		])
		const usage = await call('usage.list', { workId })
		const records = usage.records.map((r) => r.usage)
		// Bulletin timing is independent of chapter completion. Count every dispatch,
		// but don't require a notification to fire before the playtest gate.
		for (const r of records.filter((r) => r.role === 'producer'))
			expect(r.origin).toBe('bulletin')
		expect(
			new Set(
				records.filter((r) => r.origin !== 'bulletin').map((r) => r.role),
			),
		).toEqual(
			new Set([
				'archivist',
				'writer',
				'reviewer',
				'director',
				'painter',
				'art_supervisor',
			]),
		)
		expect(usage.totals.requestCount).toBe(records.length)
		if (record) {
			checkRequests(sent, records)
			await cp(join(root, 'recording'), 'tests/fixtures/v8-w2', {
				recursive: true,
			})
		} else expect(sent).toEqual([])
		await reviewAfterProduction(call, workId)
	} finally {
		vi.unstubAllEnvs()
		vi.unstubAllGlobals()
		await server?.close()
		await rm(root, { recursive: true, force: true })
	}
})

it('W2 回放：两个场景跨脚本、导演参数与回执双向关联，不混淆场次或改写正文', async () => {
	const shape = (
		first: string,
		second: string,
		chosen: string,
		source = '桥边。',
		asset = 'b123cdef',
		cast = `${first}、${second}`,
	) =>
		requestIdentity(
			new Request('https://local.invalid/v1/chat/completions', {
				method: 'POST',
				body: JSON.stringify({
					asset,
					messages: [
						{
							role: 'user',
							content: `### 全章说话人与明确登场（按角色编号归并，不等于要求画立绘）\nalice：${cast}\nbob：${second}\n\n### 现稿`,
						},
						{
							role: 'tool',
							content:
								'--- 场景 ' +
								first +
								'：甲 ---\n' +
								source +
								'\n--- 场景 ' +
								second +
								'：乙 ---',
						},
						{
							role: 'assistant',
							tool_calls: [
								{
									function: { arguments: JSON.stringify({ sceneId: chosen }) },
								},
							],
						},
						{
							role: 'tool',
							content: `场景 ${chosen} 已排好：已写入 2 条舞台指令；`,
						},
					],
				}),
			}),
			true,
			true,
		)
	const before = await shape('1111abcd', '2222abcd', '2222abcd')
	const now = await shape('3333abcd', '4444abcd', '4444abcd')
	expect(now.key).toBe(before.key)
	const reply = JSON.stringify({
		sceneId: '1111abcd',
		arguments: JSON.stringify({ sceneId: '2222abcd' }),
		assetId: '1111abcd',
	})
	expect(JSON.parse(now.restore(before.scrub(reply)))).toEqual({
		sceneId: '3333abcd',
		arguments: JSON.stringify({ sceneId: '4444abcd' }),
		assetId: '1111abcd',
	})
	for (const other of [
		await shape('3333abcd', '4444abcd', '3333abcd'),
		await shape('3333abcd', '4444abcd', '5555abcd'),
		await shape('3333abcd', '3333abcd', '3333abcd'),
		await shape('3333abcd', '4444abcd', '4444abcd', '风停。'),
		await shape('3333abcd', '4444abcd', '4444abcd', '桥边。', '4444abcd'),
		await shape(
			'3333abcd',
			'4444abcd',
			'4444abcd',
			undefined,
			undefined,
			'4444abcd、3333abcd',
		),
	])
		expect(other.key).not.toBe(before.key)
})

it('C01 / S27：跨作草稿、会话锚点和焦点独立；指定第三张只发送意见，不批准整批', async () => {
	await replayScenario(async (h, p) => {
		const focus = {
			kind: 'chapter',
			id: chapterId,
			chapterId,
			objectRevision: 1,
		} as const
		const open = (id: string) =>
			h.call('session.open', {
				workId: id,
				role: 'producer',
				anchorKind: 'work',
				anchorId: id,
				focus,
			})
		const a = await open(workId),
			b = await open(workB)
		const { sessionId } = a.session
		expect(b.session.sessionId).not.toBe(sessionId)
		expect(await open(workId)).toMatchObject({
			created: false,
			session: { sessionId, anchorKind: 'work', anchorId: workId },
			focus,
		})
		const { asset } = await prepareVisualResult({
			project: p,
			workId,
			volumeId,
		})
		p.store.createProposal({
			workId,
			sessionId,
			proposalId: 'redraw-all',
			targetKind: 'asset',
			targetId: asset.assetId,
			targetRevision: asset.revision,
			actionKind: 'batch_redraw',
			summary: {
				title: '整批返工',
				payload: { batchId: 'full-set', groupId: 'plan-a' },
			},
		})
		const { decisionRef } = await h.call('crew.item', {
			workId,
			itemId: 'redraw-all',
		})
		if (!decisionRef) throw new Error('缺批次决定。')
		const left = {
			workId,
			kind: 'session' as const,
			ownerId: sessionId,
			baseRevision: 1,
		}
		const right = { ...left, workId: workB, ownerId: b.session.sessionId }
		const { draft } = await h.call('crew.draft.put', {
			...left,
			content: { text: '第三张', focus, decisionRef },
		})
		const keep = await h.call('crew.draft.put', {
			...right,
			content: { text: '另一部的意见', focus },
		})
		await h.restart()
		expect((await h.call('crew.draft.get', left)).draft).toEqual(draft)
		await h.call('session.send', {
			workId,
			sessionId,
			draft: { draftId: draft.draftId, baseRevision: 1 },
		})
		await h.settled()
		const result = await h.call('session.get', { workId, sessionId })
		expect(
			result.entries.find((entry) => entry.actor === 'user'),
		).toMatchObject({ text: '第三张', focus })
		expect(
			result.entries.some((entry) => entry.messageRole === 'assistant'),
		).toBe(true)
		expect((await h.call('crew.draft.get', left)).draft).toBeNull()
		expect((await h.call('crew.draft.get', right)).draft).toEqual(keep.draft)
		expect(p.store.getProposal('redraw-all')?.status).toBe('pending')
		expect(p.database.prepare('SELECT * FROM decision').all()).toEqual([])
		expect(h.requests).toHaveLength(1)
	})
})

it.each([
	['claimed', 'written'],
	['written', 'scheduled'],
	['scheduled', 'complete'],
] as const)(
	'S29 / S31 / S32：在 %s 后中断，按原决定接续，不重写、不唤醒已停止的两部作品',
	async (state, next) => {
		await replayScenario(async (h, p, b) => {
			await start(h)
			const gate = await h.item()
			expect(gate.decisionRef.decisionKind).toBe('outline')
			const enqueued = await h.call('crew.start', {
				workId: workB,
				autoStart: false,
			})
			expect(
				enqueued.queue.entries.find((e) => e.workId === workB)?.eligible,
			).toBe(true)
			await h.call('crew.stop', { workId: workB })
			const unstarted = () =>
				b.database
					.prepare(
						'SELECT status,started_at,interrupted_at FROM task_execution WHERE task_kind IS NOT NULL',
					)
					.all()
			expect(unstarted()).toEqual([
				{ status: 'held', started_at: null, interrupted_at: null },
			])
			await h.call('crew.stop', { workId })
			await prepareVisualResult({ project: p, workId, volumeId })
			const selection = {
				baseRevisions: [{ workId, outlineRevision: 1 }],
				renames: [
					{
						kind: 'chapter' as const,
						id: chapterId,
						workId,
						title: '雨后石桥',
					},
				],
			}
			const input = bindDecision(gate.decisionRef, selection)
			p.database.exec(
				"CREATE TRIGGER cut_before_next BEFORE UPDATE OF state ON decision WHEN NEW.state='" +
					next +
					"' BEGIN SELECT RAISE(ABORT,'W2 power loss'); END",
			)
			try {
				await expect(
					h.call('session.proposal.resolve', input),
				).rejects.toThrow()
			} finally {
				p.database.exec('DROP TRIGGER cut_before_next')
			}
			const interrupted = p.database
				.prepare(
					'SELECT state,execution_ids,selection FROM decision WHERE decision_id=?',
				)
				.get(input.decisionId)
			assert(interrupted, '断电前必须已写入决定')
			expect(interrupted.state).toBe(state)
			expect(JSON.parse(String(interrupted.selection))).toEqual(selection)
			expect(p.store.getChapter(workId, chapterId)?.title).toBe(
				state === 'claimed' ? '雨中庭院 1' : '雨后石桥',
			)
			const queue = await h.restart()
			expect(queue.entries).toHaveLength(2)
			for (const entry of queue.entries)
				expect(entry).toMatchObject({
					manualStop: true,
					eligible: false,
					resumeRefs: [],
				})
			const key = { workId, decisionId: input.decisionId }
			const receipt = await h.call('crew.decision', key)
			expect(receipt).toMatchObject({
				acceptedSelection: selection,
				status: 'held',
				queue: { activeWorkId: null },
			})
			expect(receipt.executionIds).toHaveLength(1)
			if (state === 'scheduled')
				expect(JSON.parse(String(interrupted.execution_ids))).toEqual(
					receipt.executionIds,
				)
			expect(receipt.writes.filter((w) => w.kind === 'outline')).toEqual([
				{ kind: 'outline', id: workId, revision: 2 },
			])
			expect(
				(await p.read(projectFiles.chapter({ workId, volumeId, chapterId })))
					.title,
			).toBe('雨后石桥')
			expect(
				(
					await h.call(
						'session.proposal.resolve',
						bindDecision(gate.decisionRef, selection),
					)
				).receipt,
			).toEqual(receipt)
			expect(h.requests).toHaveLength(1)
			await h.call('crew.resume', { workId })
			await h.idle()
			expect((await h.item()).decisionRef.decisionKind).toBe('choose_style')
			await h.restart()
			expect(await h.call('crew.decision', key)).toMatchObject({
				executionIds: receipt.executionIds,
				status: 'executed',
			})
			expect(
				(await h.call('workflow.outline.get', { workId })).baseRevisions,
			).toEqual([{ workId, outlineRevision: 2 }])
			expect(
				p.database.prepare('SELECT decision_id FROM decision').all(),
			).toEqual([{ decision_id: key.decisionId }])
			expect(unstarted()).toEqual([
				{ status: 'held', started_at: null, interrupted_at: null },
			])
		})
	},
)

it('S30：排队不抢占，立即切换等旧执行交槽，B 等确认时 A 恢复且不重复派发', async () => {
	let entered: PromiseWithResolvers<void>, release: PromiseWithResolvers<void>
	await replayScenario(
		async (h, p) => {
			try {
				await h.call('crew.start', { workId })
				await entered.promise
				await h.call('crew.start', { workId: workB })
				const waiting = await h.call('crew.prioritize', {
					workId: workB,
					preemptActive: false,
				})
				expect(waiting.activeWorkId).toBe(workId)
				expect(waiting.entries.find((e) => e.workId === workB)?.eligible).toBe(
					true,
				)
				const switching = h.call('crew.prioritize', {
					workId: workB,
					preemptActive: true,
				})
				await new Promise<void>((resolve) => setImmediate(resolve))
				expect((await h.call('crew.queue', {})).activeWorkId).toBe(workId)
				release.resolve()
				expect((await switching).activeWorkId).toBe(workB)
				const stopped = await h.idle()
				expect(stopped.entries.map((e) => e.state)).toEqual([
					'waiting_confirm',
					'waiting_confirm',
				])
				expect(h.requests).toHaveLength(2)
				expect(h.requests[0]).toContain(workB)
				expect(h.requests[1]).toContain(workId)
				const original = p.database
					.prepare(
						"SELECT execution_id,status FROM task_execution WHERE interrupt_reason='preempted'",
					)
					.get()
				assert(
					typeof original?.execution_id === 'string',
					'抢占后应留下原始执行标识',
				)
				expect(original.status).toBe('resumed')
				expect(
					p.database
						.prepare(
							'SELECT status FROM task_execution WHERE resumes_execution_id=?',
						)
						.all(original.execution_id),
				).toEqual([{ status: 'delivered' }])
				for (const e of h.events)
					if (e.type === 'crew.queueChanged')
						expect(
							e.payload.entries.filter((row) => row.state === 'running').length,
						).toBeLessThanOrEqual(1)
				await h.restart()
				expect(h.requests).toHaveLength(2)
			} finally {
				release.resolve()
			}
		},
		() => {
			entered = Promise.withResolvers<void>()
			release = Promise.withResolvers<void>()
			let active = true
			return {
				beforeModel: async () => {
					if (!active) return
					active = false
					entered.resolve()
					await release.promise
				},
			}
		},
	)
})

it('C01 / S33 / S34：仅接续指定尾轮，真正重发使用新请求，已交付后再次重启不重复', async () => {
	await replayScenario(
		async (h, p) => {
			await h.call('crew.start', { workId, autoStart: false })
			await h.call('crew.stop', { workId })
			async function interrupted(role: 'writer' | 'reviewer') {
				const {
					session: { sessionId },
				} = await h.call('session.open', {
					workId,
					role,
					anchorKind: 'chapter',
					anchorId: chapterId,
				})
				const { entry } = await h.call('session.send', {
					workId,
					sessionId,
					text: role + ' 的原始意见',
				})
				await h.settled()
				expect(
					(await h.call('session.get', { workId, sessionId })).session.status,
				).not.toBe('done')
				return {
					workId,
					sessionId,
					tailEntryId: entry.entryId,
					interruptedExecutionId: entry.executionId,
				}
			}
			const selected = await interrupted('writer')
			const other = await interrupted('reviewer')
			await expect(
				h.call('session.retry', {
					...selected,
					tailEntryId: other.tailEntryId,
				}),
			).rejects.toThrow()
			expect(h.requests.slice(1)).toHaveLength(3)
			for (const request of h.requests.slice(1))
				expect(request).toContain('reviewer 的原始意见')
			const resume = await h.call('session.retry', selected)
			await h.settled()
			expect(resume.resumesExecutionId).toBe(selected.interruptedExecutionId)
			expect(h.requests).toHaveLength(5)
			expect(h.requests[4]).toContain('writer 的原始意见')
			expect(h.requests[4]).not.toContain('reviewer 的原始意见')
			const history = () =>
				p.database
					.prepare('SELECT request_key,state FROM model_request ORDER BY rowid')
					.all()
			const charged = () =>
				p.database.prepare('SELECT request_key FROM usage ORDER BY rowid').all()
			const actual = history()
			expect(actual).toHaveLength(5)
			expect(new Set(actual.map((r) => r.request_key))).toHaveLength(5)
			expect(actual.at(-1)?.state).toBe('delivered')
			expect(charged()).toEqual(
				actual.map(({ request_key }) => ({ request_key })),
			)
			const delivered = await h.call('session.get', {
				workId,
				sessionId: selected.sessionId,
			})
			expect(delivered.session.status).toBe('done')
			expect(delivered.entries.at(-1)?.messageRole).toBe('assistant')
			const restored = await h.restart()
			expect(restored.entries[0]).toMatchObject({
				manualStop: true,
				eligible: false,
				state: 'paused',
			})
			await h.restart()
			expect(
				(await h.call('session.get', { workId, sessionId: selected.sessionId }))
					.entries,
			).toEqual(delivered.entries)
			expect(
				(await h.call('session.get', { workId, sessionId: other.sessionId }))
					.session.status,
			).not.toBe('done')
			expect(history()).toEqual(actual)
			expect(charged()).toHaveLength(5)
			expect(h.requests).toHaveLength(5)
		},
		() => ({ statuses: [401, 503, 503, 503, 200] }),
	)
})

it('G2 m1 / S29：消息提交后断电，按原会话和执行派发一次', async () => {
	await replayScenario(async (h, p) => {
		const { session } = await h.call('session.open', {
			workId,
			role: 'producer',
			anchorKind: 'work',
			anchorId: workId,
		})
		const text = '断电后的原始消息只发送一次。'
		p.database.exec(`CREATE TRIGGER cut_session_dispatch
			BEFORE UPDATE OF status ON task_execution
			WHEN OLD.status='pending' AND NEW.status='queued' AND OLD.task_kind IS NULL
			BEGIN SELECT RAISE(ABORT,'G2 m1 power loss'); END`)
		try {
			await expect(
				h.call('session.send', { workId, sessionId: session.sessionId, text }),
			).rejects.toBeDefined()
		} finally {
			p.database.exec('DROP TRIGGER cut_session_dispatch')
		}
		const saved = p.store
			.listSessionEntries(session.sessionId)
			.filter((entry) => entry.actor === 'user')
		expect(saved).toHaveLength(1)
		const { entryId } = saved[0]
		const original = p.database
			.prepare(
				'SELECT execution_id,status,tail_entry_id FROM task_execution WHERE session_id=?',
			)
			.get(session.sessionId)
		const executionId = original?.execution_id
		assert(typeof executionId === 'string', '断电前消息须已关联待执行任务')
		expect(original).toMatchObject({
			execution_id: expect.any(String),
			status: 'pending',
			tail_entry_id: entryId,
		})
		expect(h.requests).toHaveLength(0)
		await h.restart()
		await expect
			.poll(
				() =>
					p.database
						.prepare('SELECT status FROM task_execution WHERE execution_id=?')
						.get(executionId)?.status,
			)
			.toBe('delivered')
		expect(h.requests).toHaveLength(1)
		expect(h.requests[0]).toContain(text)
		await h.restart()
		expect(h.requests).toHaveLength(1)
		expect(
			p.database
				.prepare(
					'SELECT execution_id,task_id FROM task_execution WHERE session_id=?',
				)
				.all(session.sessionId),
		).toEqual([{ execution_id: executionId, task_id: entryId }])
		expect(
			p.store
				.listSessionEntries(session.sessionId)
				.filter((entry) => entry.actor === 'user')
				.map((entry) => entry.entryId),
		).toEqual([entryId])
	})
})

it('G2 m2 / S29：正式占位提交后断电，重启只补一次发布和原处理回执', async () => {
	await replayScenario(
		async (h, p) => {
			const assetId = 'cg-stone'
			pending(p, assetId)
			await scene(p, '@cg cg-stone\n: 石桥灯火。 #1111')
			await plan(h, p, { gate: true })
			await start(h)
			const { binding } = await failure(h, assetId)
			p.database.exec(`CREATE TRIGGER cut_placeholder_publication
			BEFORE INSERT ON chapter_publication
			BEGIN SELECT RAISE(ABORT,'G2 m2 power loss'); END`)
			try {
				await expect(
					h.call('workflow.asset.usePlaceholder', binding),
				).rejects.toBeDefined()
			} finally {
				p.database.exec('DROP TRIGGER cut_placeholder_publication')
			}
			const resolution = p.database.prepare(
				'SELECT claim_id,result_ref FROM asset_resolution WHERE failed_attempt_id=?',
			)
			const before = resolution.get(binding.failedAttemptId)
			assert(
				typeof before?.result_ref === 'string',
				'正式占位应先持久化处理回执',
			)
			expect(JSON.parse(before.result_ref)).toMatchObject({
				publicationPending: 1,
			})
			const formal = p.store.getAsset(workId, assetId)
			expect(formal?.currentContent?.contentId).toEqual(expect.any(String))
			expect(p.store.getChapter(workId, chapterId)?.published).toBe(false)
			await h.restart()
			const publication = await h.call('workflow.publication', {
				workId,
				chapterId,
			})
			expect(publication).toMatchObject({
				publicationId: expect.any(String),
				published: true,
				playable: true,
				placeholderIds: [assetId],
			})
			const result = await h.call('workflow.asset.usePlaceholder', binding)
			expect(result).toMatchObject({
				receipt: { claimId: before.claim_id, status: 'placeholder' },
				publication,
			})
			expect(p.store.getAsset(workId, assetId)?.currentContent).toEqual(
				formal?.currentContent,
			)
			await h.restart()
			expect(await h.call('workflow.asset.usePlaceholder', binding)).toEqual(
				result,
			)
			expect(
				p.database
					.prepare(
						'SELECT publication_id FROM chapter_publication WHERE work_id=? AND chapter_id=?',
					)
					.all(workId, chapterId),
			).toEqual([{ publication_id: publication.publicationId }])
		},
		(p, _b, mode) => ({ ...artTransport(p, mode), offlineTurn: assistant }),
	)
})

const w2PackageDigest = (bytes: Buffer) =>
	createHash('sha256').update(bytes).digest('hex')

const w2CheckpointHost = (dataDir: string) =>
	creator(dataDir, createTestCipher())

it('S46/S48：冻结清单逐字节；同包仅批准 A，B 的版本、目录和存档不变', async () => {
	const root = await tempdir('nl-w2-pack-')
	try {
		using project = await makeProject(join(root, 'book'))
		const dataDir = join(root, 'creator')
		await mkdir(join(dataDir, 'projects'), { recursive: true })
		await writeFile(join(dataDir, 'projects', workId), project.root)
		await using host = w2CheckpointHost(dataDir)
		const volumeFile = projectFiles.volume(volumeId)
		const volume = await project.read(volumeFile)
		await project.write(volumeFile, {
			...volume,
			workIds: [...volume.workIds, workB],
		})
		await project.write(projectFiles.work(volumeId, workB), {
			...(await project.read(projectFiles.work(volumeId, workId))),
			workId: workB,
			title: '仅有目录的作品 B',
			chapterIds: [chapterId],
		})
		await project.write(
			projectFiles.chapter({ ...ref, workId: workB }),
			await project.read(projectFiles.chapter(ref)),
		)
		await scene(project, ': 这段会被冻结。 #aaaa')
		const published = await publishChapter(project, ref, 'production')
		expect(published.changed).toBe(true)
		expect(
			await host.call('workflow.publication', { workId, chapterId }),
		).toMatchObject({
			publicationId: published.publication.publicationId,
			published: true,
			playable: true,
		})
		const packageOnce = async (name: string) => {
			const destination = join(root, `${name}.novelive`)
			const preview = await previewExport({
				projectRoot: project.root,
				scope: { level: 'series' },
			})
			await exportProject({ manifestId: preview.manifestId, destination })
			using archive = await openPackage(destination)
			expect(preview.entries.length).toBeGreaterThan(0)
			expect([...archive.entries()].sort()).toEqual(
				preview.entries.map((entry) => entry.path).sort(),
			)
			for (const entry of preview.entries) {
				const bytes = await buffer(await archive.openEntry(entry.path))
				expect([bytes.length, w2PackageDigest(bytes)]).toEqual([
					entry.bytes,
					entry.sha256,
				])
			}
			return destination
		}
		// Share currently crosses native IPC, not Creator's registry. Exercise
		// exactly its production export/install/progress functions, no mock IPC.
		const library = await InstalledPackages.open(root, root)
		const progress = new FileProgressStore(root)
		const noTrash = async () => {
			throw new Error('B still owns the old archive')
		}
		const first = await packageOnce('first')
		const initial = await library.inspectPackage(first)
		expect(initial.works.map(({ relation }) => relation)).toEqual([
			'new',
			'new',
		])
		await library.install(
			first,
			[],
			initial.packageId,
			async (migrations, publish) => {
				expect(migrations).toEqual([])
				await publish()
			},
			noTrash,
		)
		const quick = { kind: 'quick' } as const
		const thumb = await picture('#654321')
		const snap = {
			position: { chapterId, sceneId, sentenceId: 'aaaa' },
			stage: {
				...emptyStage(),
				text: { kind: 'narration' as const, content: [] },
			},
			active: [],
		}
		await progress.saveSlot(packageProgressId(workId), quick, snap, thumb)
		const other = packageProgressId(workB)
		await progress.saveSlot(other, quick, snap, thumb)
		const prior = await progress.load(other)
		expect(prior?.saves).toHaveLength(1)
		const unchanged = await library.outline(workB, 1)
		const second = await packageOnce('second')
		const inspection = await library.inspectPackage(second)
		expect(inspection.works.map(({ relation }) => relation)).toEqual([
			'update',
			'update',
		])
		const result = await library.install(
			second,
			[{ workId, incomingVersion: 2, installedVersion: 1 }],
			inspection.packageId,
			async (maps, publish) => {
				expect(maps.map((map) => map.workId)).toEqual([workId])
				await progress.migrateAndPublish(
					maps.map((map) => ({
						workId: packageProgressId(map.workId),
						fromVersion: map.installedVersion,
						toVersion: map.incomingVersion,
						chapters: map.chapters,
					})),
					publish,
				)
			},
			noTrash,
		)
		expect(result).toEqual({
			installed: [{ workId, version: 2 }],
			skipped: [{ workId: workB, reason: 'not_approved' }],
		})
		expect(library.hasVersion(workB, 1)).toBe(true)
		expect(library.hasVersion(workB, 2)).toBe(false)
		expect(await library.outline(workB, 1)).toEqual(unchanged)
		expect(await progress.load(other)).toEqual(prior)
		expect(await progress.loadLegacySaves(other)).toEqual([])
	} finally {
		await rm(root, { recursive: true, force: true })
	}
})

it('W2：无工程时，应用级画风库仍能严格回放分析、确认和试画', async () => {
	const root = await tempdir('nl-w2-style-')
	const env = {
		NL_REPLAY: process.env.NL_REPLAY,
		NL_CASSETTE_DIR: process.env.NL_CASSETTE_DIR,
	}
	try {
		process.env.NL_REPLAY = 'strict'
		process.env.NL_CASSETTE_DIR = directory
		await using host = w2CheckpointHost(root)
		await host.call('config.update', {
			models: {
				visual: {
					...connection,
					model: visionFor('e2e').model,
					inheritFast: false,
				},
				image: {
					baseUrl: connection.baseUrl,
					apiKey: connection.apiKey,
					model: imageModel,
					nativeMaxEdge: 1536,
					concurrency: 1,
					retries: 0,
					quality: 'medium',
					postProcess: 'off',
					upscaleTier: 'anime',
					family: 'seedream',
				},
			},
		})
		const { id: styleId } = await host.call('styleLibrary.create', {
			name: '晴天',
			userDescription: e2eUserDescription,
		})
		for (const key of runnerReferenceKeys)
			await host.call('styleLibrary.uploadReference', {
				styleId,
				fileName: `${key}.png`,
				bytesBase64: (
					await referencePng(key, { mono: key === 'ink' })
				).toString('base64'),
			})
		await host.call('styleLibrary.startAnalysis', { styleId })
		const read = async () =>
			(await host.call('styleLibrary.list', {})).styles[0]
		await expect
			.poll(async () => (await read()).status, { timeout: 15000 })
			.not.toBe('analyzing')
		const review = await read()
		expect(review.status, JSON.stringify(review.steps)).toBe('review')
		expect(review.generatedDescription).toBe(e2eGeneratedDescription)
		expect(Object.values(review.steps).map(({ state }) => state)).toEqual([
			'done',
			'done',
			'done',
		])
		const samples = review.references.filter((item) => item.origin === 'sample')
		expect(samples.length).toBeGreaterThan(1)
		await host.call('styleLibrary.confirmSamples', {
			styleId,
			keep: samples.map(({ id }) => id),
			discard: [],
		})
		expect((await host.call('styleLibrary.confirm', { styleId })).status).toBe(
			'ready',
		)
		const { trials } = await host.call('styleLibrary.drawTrial', {
			styleId,
			assetType: 'sprite',
			prompt: e2eTrialInputPrompt,
		})
		expect(trials[0]).toMatchObject({
			id: expect.any(String),
			assetType: 'sprite',
		})
		await expect(
			readFile(join(root, 'projects', workId)),
		).rejects.toMatchObject({ code: 'ENOENT' })
	} finally {
		for (const [key, value] of Object.entries(env))
			if (value === undefined) delete process.env[key]
			else process.env[key] = value
		await rm(root, { recursive: true, force: true })
	}
})

async function startW2ScopeRework(
	h: Harness,
	i: CommandInput<'crew.rework.preview'>,
) {
	const preview = await h.call('crew.rework.preview', i)
	const { batchId } = await h.call('crew.rework.propose', {
		...i,
		previewRef: preview.previewRef,
		start: true,
	})
	if (!batchId) throw new Error('未建立批次')
	return { workId, batchId }
}
it('S37：更新基准后，旧差分不能采用或消除过期标记', () =>
	replayScenario(async (h, p) => {
		const base = 'courtyard/day',
			assetId = 'courtyard/night'
		const current = await upload(h, base, 'navy', 0, 'location')
		const create = () =>
			registerPainterCandidate(p, {
				workId,
				volumeId,
				assetId,
				kind: 'variant',
				baseAssetId: base,
				baseRef: current.currentContent,
				metadata: { locationId: 'courtyard' },
				imageData: pictureBytes,
			})
		const pictureBytes = await picture('black')
		const first = await create()
		await h.call('bibleAssets.adoptCandidate', {
			workId,
			assetId,
			candidateId: first.candidate.candidateId,
			targetRevision: first.asset.revision,
		})
		const formal = p.store.getAsset(workId, assetId)?.currentContent
		expect(formal?.contentId).toEqual(expect.any(String))
		const old = await create()
		await upload(h, base, 'grey', current.asset.revision, 'location')
		const scope = await h.call('crew.rework.scope', {
			workId,
			staleOnly: true,
			locationIds: ['courtyard'],
		})
		expect(
			scope.targets.some(
				(t) => t.targetId === assetId && t.inputRef.baseAssetId === base,
			),
		).toBe(true)
		const draft = await h.call('crew.draft.put', {
			workId,
			kind: 'review',
			ownerId: assetId,
			baseRevision: old.asset.revision,
			content: { visual: { assetId, candidateId: old.candidate.candidateId } },
		})
		await expect(
			h.call('workflow.stage.preview', {
				workId,
				draftId: draft.draft.draftId,
			}),
		).rejects.toThrow()
		const stale = p.store.getAsset(workId, assetId)
		assert(stale, '画风更新后仍应保留旧素材')
		expect(stale.status).toBe('stale')
		await expect(
			h.call('bibleAssets.adoptCandidate', {
				workId,
				assetId,
				candidateId: old.candidate.candidateId,
				targetRevision: stale.revision,
			}),
		).rejects.toThrow()
		expect(p.store.getAsset(workId, assetId)).toMatchObject({
			status: 'stale',
			currentContent: formal,
		})
	}))

it('S42：真实共享依赖去重、保留跨筛选选择；部分失败只重试失败项', () =>
	replayScenario(
		async (h, p) => {
			for (const id of ['cg-bridge', 'cg-tree']) pending(p, id)
			const uses = p.database.prepare(
				'INSERT INTO chapter_asset_ref VALUES (?,?,?,?,?,1,?)',
			)
			for (const id of [chapterId, 'ch-2'])
				uses.run(workId, id, 1, sceneId, 'cg-bridge', 'cg')
			uses.run(workId, chapterId, 1, sceneId, 'cg-tree', 'cg')
			const scoped = await h.call('crew.rework.scope', {
				workId,
				chapterIds: ['ch-2'],
				selectedIds: ['cg-tree'],
			})
			expect(scoped.selectedIds).toEqual(['cg-tree'])
			expect(scoped.targets).toMatchObject([
				{
					targetId: 'cg-bridge',
					kind: 'cg',
					uses: [{ chapterId: 'ch-2', sceneId }],
					sharedUses: [{ chapterId, sceneId }],
				},
			])
			const request = {
				workId,
				reason: '新视角',
				actionKind: 'redraw_chapter_assets' as const,
				targets: [chapterId, 'ch-2'],
			}
			const preview = await h.call('crew.rework.preview', request)
			expect(preview.frozenTargets).toHaveLength(2)
			expect(preview.usageRef.images).toBe(2)
			expect(preview.frozenTargets.map((item) => item.targetId).sort()).toEqual(
				['cg-bridge', 'cg-tree'],
			)
			const key = await startW2ScopeRework(h, request)
			await h.idle()
			const batch = await h.call('crew.rework.get', key)
			expect(batch.status, JSON.stringify(batch)).toBe('partial_failure')
			const bridge = batch.targets.find((t) => t.targetId === 'cg-bridge')
			const tree = batch.targets.find((t) => t.targetId === 'cg-tree')
			assert(tree?.executionId, '失败的树图应有原始执行记录')
			expect(bridge?.status).toBe('success')
			expect(tree.status).toBe('failed')
			await expect(
				h.call('crew.rework.retryFailed', { ...key, targetIds: ['cg-bridge'] }),
			).rejects.toThrow()
			await h.call('crew.rework.retryFailed', {
				...key,
				targetIds: ['cg-tree'],
			})
			await h.idle()
			const retried = await h.call('crew.rework.get', key)
			expect(retried.status, JSON.stringify(retried)).toBe('success')
			expect(retried.targets.find((t) => t.targetId === 'cg-bridge')).toEqual(
				bridge,
			)
			const retry = retried.targets.find((t) => t.targetId === 'cg-tree')
			assert(retry?.executionId, '重试应生成新执行')
			expect(retry.executionId).not.toBe(tree.executionId)
		},
		(p, _, mode) => {
			let first = true
			return {
				imageEngine: artTransport(p, mode, (prompt) => {
					if (first && prompt.includes('cg-tree')) {
						first = false
						return 'refuse'
					}
					return 'draw'
				}).imageEngine,
				offlineTurn: assistant,
			}
		},
	))

const scriptKey = {
	workId,
	kind: 'script' as const,
	ownerId: chapterId,
	baseRevision: 1,
}
it('C16：按原段切分，表情只落到所选演员图层，保留动作、内心对白和另一场的别名', () =>
	replayScenario(async (h, p) => {
		const body = 'rin/coat/neutral',
			face = 'rin/coat/smile'
		await p.write(
			projectFiles.character({ level: 'work', workId, volumeId }, 'rin'),
			{
				formatVersion,
				entries: [
					{
						id: 'rin',
						name: '凛',
						aliases: [],
						status: 'confirmed',
						firstSeenChapter: chapterId,
					},
				],
			},
		)
		const portrait = await adoptStyledCharacter(h, p, body, 'teal', 'rin')
		const styleRef = p.store.getAsset(workId, 'main_visual')?.currentContent
		assert(styleRef, '表情派生应绑定已采用的画风')
		const drawing = await registerPainterCandidate(p, {
			workId,
			volumeId,
			assetId: face,
			kind: 'expression',
			baseAssetId: body,
			baseRef: portrait.currentContent,
			styleRef,
			imageData: await picture('navy'),
		})
		await h.call('bibleAssets.adoptCandidate', {
			workId,
			assetId: face,
			candidateId: drawing.candidate.candidateId,
			targetRevision: drawing.asset.revision,
		})
		const file = projectFiles.chapter(ref)
		const doc = await p.read(file)
		const paragraphIds = ['p0001', 'p0002']
		await p.write(file, { ...doc, paragraphIds })
		await p.writeFile(
			projectFiles.scene(ref, sceneId),
			'scene 庭院\nsource p0001-p0002\n\n: 灯光。 #aaaa\n',
		)
		indexImportedSource(p.database, [
			{
				workId,
				volumeId,
				chapters: [
					{
						chapterId,
						title: doc.title,
						paragraphs: paragraphIds.map((id) => ({ id, text: id })),
					},
					{
						chapterId: 'ch-2',
						title: '另章',
						paragraphs: [{ id: 'p0001', text: '另章' }],
					},
				],
			},
		])
		const first = {
			sceneId,
			sourceIds: ['p0001'],
			nvs:
				'scene 灯下\nsource p0001-p0001\n\n@show ' +
				body +
				' left\nrin (inner): {em}风停了。{/em} #aaaa\n@wait 0.2 #cccc\n',
		}
		const second = {
			sceneId: 'abcd1234',
			sourceIds: ['p0002'],
			nvs:
				'scene 门外\nsource p0002-p0002\n\n@show ' +
				body +
				' right\nrin as 旅人: 灯火依旧。 #bbbb\n',
		}
		const stage = async (scenes: (typeof first)[]) => {
			const { draft } = await h.call('crew.draft.put', {
				...scriptKey,
				content: { scenes },
			})
			return { workId, draftId: draft.draftId }
		}
		const overlapping = await stage([
			first,
			{ ...second, sourceIds: ['p0001'] },
		])
		await expect(h.call('editor.previewImpact', overlapping)).rejects.toThrow()
		expect((await p.read(file)).sceneIds).toEqual([sceneId])
		const key = await stage([first, second])
		const impact = await h.call('editor.previewImpact', key)
		await h.call('editor.applyDraft', { ...key, impactRef: impact.impactRef })
		const { draft } = await h.call('crew.draft.put', {
			...scriptKey,
			baseRevision: 2,
			content: {
				edits: [
					{
						sceneId,
						edit: {
							kind: 'expression',
							lineId: 'aaaa',
							previous: body,
							next: face,
						},
					},
				],
			},
		})
		const change = { workId, draftId: draft.draftId }
		const preview = await h.call('editor.previewImpact', change)
		await h.call('editor.applyDraft', {
			...change,
			impactRef: preview.impactRef,
		})
		expect(
			(await p.readFile(projectFiles.scene(ref, sceneId))).toString(),
		).toBe(
			first.nvs
				.replace(body, face)
				.replace('@wait', '@show ' + body + ' left\n@wait'),
		)
		expect(
			(await p.readFile(projectFiles.scene(ref, second.sceneId))).toString(),
		).toBe(second.nvs)
		expect(
			p.database
				.prepare(
					'SELECT scene_id,paragraph_id FROM scene_source JOIN source_location USING(anchor_id,work_id,chapter_id) WHERE chapter_id=? ORDER BY paragraph_seq',
				)
				.all(chapterId),
		).toEqual([
			{ scene_id: sceneId, paragraph_id: 'p0001' },
			{ scene_id: second.sceneId, paragraph_id: 'p0002' },
		])
		expect(
			p.database
				.prepare(
					'SELECT scene_id,asset_id FROM chapter_asset_ref WHERE chapter_id=? ORDER BY scene_id,asset_id',
				)
				.all(chapterId),
		).toEqual([
			{ scene_id: sceneId, asset_id: body },
			{ scene_id: sceneId, asset_id: face },
			{ scene_id: second.sceneId, asset_id: body },
		])
	}))

async function editDuringProduction(
	h: Harness,
	baseRevision: number,
	previous: string,
	next: string,
) {
	const { draft } = await h.call('crew.draft.put', {
		...scriptKey,
		baseRevision,
		content: {
			edits: [
				{
					sceneId,
					edit: {
						kind: 'text',
						lineId: 'aaaa',
						previous: ': ' + previous,
						next: ': ' + next,
					},
				},
			],
		},
	})
	const key = { workId, draftId: draft.draftId }
	const impact = await h.call('editor.previewImpact', key)
	expect(await h.call('workflow.stage.preview', key)).toEqual(impact)
	expect(impact.affectedTasks).toHaveLength(1)
	expect(impact.diff[0].after).toContain(next)
	const apply = { ...key, impactRef: impact.impactRef }
	await expect(h.call('editor.applyDraft', apply)).rejects.toThrow()
	return { input: impact.affectedTasks[0], apply }
}
const firstLine = '灯下，雨声渐远。'
const directionSummary = '用雨声衔接庭院和门外，停顿后才切入远景。'
const secondStage = 'abcdef12'
const thirdStage = 'abcdef34'

const darkOpening = [{ op: 'bg', asset: 'yard/night', atLineId: '' }]
it.each(['直接重排', '查证后断线', '漏填说明'] as const)(
	'导演交齐时收到创作者插话：%s，接着重排指定场次，不再另发总结',
	async (mode) => {
		const root = await tempdir('nl-direct-steer-')
		const p = await makeProject(join(root, 'project'), workId, 1)
		const entered = Promise.withResolvers<void>()
		const release = Promise.withResolvers<void>()
		const steer = '请换成庭院夜景，让人听见雨声就好。'
		const requests: string[] = []
		const h = crewHarness(root, 'record', new Map([[workId, p]]), {
			offlineTurn(n, raw) {
				if (!raw.includes('# 导演（Director）')) return assistant(n, raw)
				requests.push(raw)
				if (mode === '查证后断线') {
					if (requests.length === 2)
						return kernelSse('script_read_chapter', { chapterId })
					if (requests.length === 3) return new Response(null, { status: 401 })
				}
				const response = kernelSse('art_direct', {
					chapterId,
					summary:
						mode === '漏填说明' && requests.length === 2
							? undefined
							: directionSummary,
					scenes: [
						{
							sceneId,
							replaceScene: requests.length > 1,
							directives: requests.length === 1 ? [] : darkOpening,
						},
					],
				})
				if (requests.length !== 1) return response
				entered.resolve()
				return new Response(
					new ReadableStream({
						async start(controller) {
							await release.promise
							controller.enqueue(new Uint8Array(await response.arrayBuffer()))
							controller.close()
						},
					}),
					{ headers: response.headers },
				)
			},
		})
		try {
			await plan(h, p, { paint: false })
			await upload(h, 'yard/night', 'navy', 0, 'location')
			const { steps } = await h.call('workflow.get', { workId })
			await h.call('workflow.update', {
				workId,
				scopeKind: 'work',
				steps: steps.map(({ stepId, role, enabled, gate }) => ({
					stepId,
					role,
					gate,
					enabled: stepId === 'chapter_direct' || enabled,
				})),
			})
			await h.call('crew.start', { workId })
			await entered.promise
			const session = p.store
				.listSessions(workId)
				.find((s) => s.role === 'director')
			assert(session)
			const reply = await h.call('session.send', {
				workId,
				sessionId: session.sessionId,
				mode: 'steer',
				text: steer,
			})
			expect(reply.mode).toBe('steered')
			release.resolve()
			await h.idle()
			if (mode === '查证后断线') {
				await h.restart()
				await h.call('crew.resume', { workId })
				await h.idle()
			}
			expect(requests).toHaveLength(
				mode === '查证后断线' ? 4 : mode === '漏填说明' ? 3 : 2,
			)
			expect(requests[1]).toContain(steer)
			expect(requests.at(-1)).toContain(steer)
			expect(p.store.getChapter(workId, chapterId)?.revision).toBe(2)
		} finally {
			release.resolve()
			await h.shutdown()
			p.close()
		}
	},
)

it.each(['补交前查剧本', '交齐后复查'] as const)(
	'导演在%s时收到插话：能改已交场次，并复查新产生的疑点',
	async (mode) => {
		const lookup = mode === '补交前查剧本'
		const root = await tempdir('nl-direct-interleave-')
		const p = await makeProject(join(root, 'project'), workId, 1)
		const entered = Promise.withResolvers<void>()
		const release = Promise.withResolvers<void>()
		const steer = '第一场请改成庭院夜景。'
		const requests: string[] = []
		const h = crewHarness(root, 'record', new Map([[workId, p]]), {
			offlineTurn(n, raw) {
				if (!raw.includes('# 导演（Director）')) return assistant(n, raw)
				requests.push(raw)
				if (requests.length === 1)
					return kernelSse('art_direct', {
						chapterId,
						summary: directionSummary,
						scenes: [{ sceneId, directives: [] }],
					})
				if (lookup && requests.length === 2)
					return kernelSse('script_read_chapter', { chapterId })
				return kernelSse('art_direct', {
					chapterId,
					summary: directionSummary,
					scenes: [
						{
							sceneId,
							replaceScene: true,
							directives: requests.length === 2 ? [] : darkOpening,
						},
						...(lookup
							? [{ sceneId: secondStage, replaceScene: true, directives: [] }]
							: []),
					],
				})
			},
		})
		const read = DomainProject.prototype.readFile
		const spy = vi
			.spyOn(DomainProject.prototype, 'readFile')
			.mockImplementation(async function (this: DomainProject, path) {
				if (
					this.root === p.root &&
					path === projectFiles.scene(ref, sceneId) &&
					requests.length === (lookup ? 2 : 1)
				) {
					const director = p.store
						.listSessions(workId)
						.find((s) => s.role === 'director')
					// 交齐后第二次读取发生在整章复查，必须等首批工具回执确实落地。
					if (
						director &&
						p.store
							.listSessionEntries(director.sessionId)
							.some((entry) => entry.kind === 'tool')
					) {
						entered.resolve()
						await release.promise
					}
				}
				return read.call(this, path)
			})
		try {
			await plan(h, p, { paint: false })
			await upload(h, 'yard/night', 'navy', 0, 'location')
			if (lookup) {
				const file = projectFiles.chapter(ref)
				await p.write(file, {
					...(await p.read(file)),
					sceneIds: [sceneId, secondStage],
				})
				await p.writeFile(
					projectFiles.scene(ref, secondStage),
					'scene 门外\nsource p0001-p0001\n\n: 夜雨。 #bbbb\n',
				)
			}
			const { steps } = await h.call('workflow.get', { workId })
			await h.call('workflow.update', {
				workId,
				scopeKind: 'work',
				steps: steps.map(({ stepId, role, enabled, gate }) => ({
					stepId,
					role,
					gate,
					enabled: stepId === 'chapter_direct' || enabled,
				})),
			})
			await h.call('crew.start', { workId })
			await entered.promise
			const director = p.store
				.listSessions(workId)
				.find((s) => s.role === 'director')
			assert(director)
			const reply = await h.call('session.send', {
				workId,
				sessionId: director.sessionId,
				mode: 'steer',
				text: steer,
			})
			expect(reply.mode).toBe('steered')
			release.resolve()
			await h.idle()
			expect(requests).toHaveLength(3)
			expect(requests[lookup ? 2 : 1]).toContain(steer)
			if (!lookup)
				expect(
					JSON.stringify(JSON.parse(requests[2]).messages.at(-1)),
				).toContain('黑屏')
			expect(
				(await p.readFile(projectFiles.scene(ref, sceneId))).toString(),
			).toContain('@bg yard/night')
			// 清空原本就没有调度的场次不会制造新的稿本版本。
			expect(p.store.getChapter(workId, chapterId)?.revision).toBe(2)
			expect(p.store.getSession(director.sessionId)?.status).toBe('done')
		} finally {
			release.resolve()
			spy.mockRestore()
			await h.shutdown()
			p.close()
		}
	},
)

it.each([
	'complete',
	'repair',
	'resume',
	'warning',
	'review-resume',
	'interrupted',
] as const)('导演按场交付：%s，保留已写场次，不追加总结', async (mode) => {
	const reviewResume = mode === 'review-resume'
	let turns = 0
	await replayScenario(
		async (h, p) => {
			await plan(h, p, { paint: false })
			await upload(h, 'yard/night', 'navy', 0, 'location')
			const file = projectFiles.chapter(ref)
			await p.write(file, {
				...(await p.read(file)),
				sceneIds: [sceneId, secondStage, thirdStage],
			})
			for (const id of [secondStage, thirdStage]) {
				await p.writeFile(
					projectFiles.scene(ref, id),
					'scene 门外\nsource p0001-p0001\n\n: 雨还在下。 #bbbb\n',
				)
			}
			const { steps } = await h.call('workflow.get', { workId })
			await h.call('workflow.update', {
				workId,
				scopeKind: 'work',
				steps: steps.map(({ stepId, role, enabled, gate }) => ({
					stepId,
					role,
					gate,
					enabled: stepId === 'chapter_direct' || enabled,
				})),
			})
			if (mode === 'interrupted') {
				const entered = Promise.withResolvers<void>()
				const release = Promise.withResolvers<void>()
				const read = DomainProject.prototype.readFile
				const spy = vi
					.spyOn(DomainProject.prototype, 'readFile')
					.mockImplementation(async function (this: DomainProject, path) {
						if (
							this.root === p.root &&
							path === projectFiles.scene(ref, secondStage) &&
							p.store.getChapter(workId, chapterId)?.revision === 2
						) {
							entered.resolve()
							await release.promise
						}
						return read.call(this, path)
					})
				let stop: Promise<unknown> | undefined
				try {
					await h.call('crew.start', { workId })
					await entered.promise
					stop = h.call('crew.stop', { workId })
					await expect
						.poll(
							() =>
								p.database
									.prepare('SELECT manual_stop FROM work WHERE work_id=?')
									.get(workId)?.manual_stop,
						)
						.toBe(1)
				} finally {
					release.resolve()
					spy.mockRestore()
				}
				await stop
				await h.idle()
				expect(p.store.getChapter(workId, chapterId)?.revision).toBe(2)
				await h.restart()
				await h.call('crew.resume', { workId })
				await h.idle()
			} else await start(h)
			if (mode === 'resume' || reviewResume) {
				expect((await h.call('crew.queue', {})).entries[0]).toMatchObject({
					state: 'needs_attention',
					canResume: true,
				})
				await h.restart()
				await h.call('crew.resume', { workId })
				await h.idle()
			}
			const sent = h.requests
				.filter(
					(raw) =>
						raw.includes('# 导演（Director）') &&
						raw.includes(`（${chapterId}）`),
				)
				.map((raw) => JSON.parse(raw).messages.at(-1))
			expect(sent).toHaveLength(
				reviewResume ? 4 : mode === 'complete' ? 1 : mode === 'resume' ? 3 : 2,
			)
			if (reviewResume) {
				expect(JSON.stringify(sent[1].content)).toContain('黑屏')
				expect(
					(await p.readFile(projectFiles.scene(ref, thirdStage))).toString(),
				).toContain('@filter brightness value 0.6')
			}
			for (const message of sent.slice(reviewResume ? 2 : 1)) {
				const content = JSON.stringify(message.content)
				if (mode === 'warning') {
					expect(content).toContain('黑屏')
					expect(content).toContain('行号不在本场')
					expect(content).toContain('@bg missing/day')
					continue
				}
				if (reviewResume) expect(content).not.toContain(secondStage)
				else expect(content).toContain(secondStage)
				expect(content).toContain(thirdStage)
				expect(content).not.toContain(sceneId)
			}
			expect(p.store.getChapter(workId, chapterId)?.revision).toBe(
				reviewResume ? 5 : mode === 'warning' ? 3 : 2,
			)
			const director = p.store
				.listSessions(workId)
				.find((s) => s.role === 'director' && s.anchorId === chapterId)
			assert(director)
			const result = await h.call('session.get', {
				workId,
				sessionId: director.sessionId,
			})
			expect(result.session.status).toBe('done')
			expect(
				result.entries.flatMap((entry) => entry.activity?.rows ?? []),
			).toContainEqual(
				expect.objectContaining({
					label: '演出重点',
					value: directionSummary,
				}),
			)
		},
		() => ({
			offlineTurn: (n, raw) => {
				if (!raw.includes('# 导演（Director）')) return assistant(n, raw)
				if (!raw.includes(`（${chapterId}）`))
					return kernelSse('art_direct', {
						chapterId: 'ch-2',
						summary: directionSummary,
						scenes: [{ sceneId, directives: [] }],
					})
				turns++
				if ((mode === 'resume' && turns === 2) || (reviewResume && turns === 3))
					return new Response(null, { status: 401 })
				if (reviewResume && turns > 1)
					return kernelSse('art_direct', {
						chapterId,
						summary: directionSummary,
						scenes: [
							...(turns === 2
								? [
										{
											sceneId: secondStage,
											replaceScene: true,
											directives: darkOpening,
										},
									]
								: []),
							{
								sceneId: thirdStage,
								replaceScene: true,
								directives:
									turns === 2
										? [{ op: 'hide', atLineId: '' }]
										: [
												...darkOpening,
												{ op: 'filter', atLineId: '', value: 0.6 },
											],
							},
						],
					})
				const partial = (mode === 'repair' || mode === 'resume') && turns === 1
				if (mode === 'warning' && turns === 2)
					return kernelSse('art_direct', {
						chapterId,
						summary: directionSummary,
						scenes: [{ sceneId, replaceScene: true, directives: darkOpening }],
					})
				return kernelSse('art_direct', {
					chapterId,
					summary: directionSummary,
					scenes: [
						{
							sceneId,
							replaceScene: true,
							directives:
								mode === 'warning' || reviewResume
									? [
											{ op: 'cg', asset: 'none', atLineId: 'dead' },
											{ op: 'bg', asset: 'missing/day', atLineId: '' },
										]
									: darkOpening,
						},
						{
							sceneId: secondStage,
							replaceScene: mode === 'interrupted',
							directives: partial ? [{ op: 'hide', atLineId: '' }] : [],
						},
						...(partial
							? []
							: [
									{
										sceneId: thirdStage,
										directives: reviewResume ? darkOpening : [],
									},
								]),
					],
				})
			},
		}),
	)
})
it('S36 / finish_old：演出期间连续两次正式应用，以冻结的原章完成出图，不把旧演出覆盖回新稿', async () => {
	let entered: PromiseWithResolvers<void>, release: PromiseWithResolvers<void>
	await replayScenario(
		async (h, p) => {
			await plan(h, p)
			const { steps } = await h.call('workflow.get', { workId })
			await h.call('workflow.update', {
				workId,
				scopeKind: 'work',
				steps: steps.map(({ stepId, role, enabled, gate }) => ({
					stepId,
					role,
					gate,
					enabled: stepId === 'chapter_direct' || enabled,
				})),
			})
			await h.call('crew.start', { workId })
			let frozen: string | undefined
			try {
				await entered.promise
				for (const [i, before, after] of [
					[1, firstLine, '灯灭了。'],
					[2, '灯灭了。', '朝阳升起。'],
				] as const) {
					const { input, apply } = await editDuringProduction(
						h,
						i,
						before,
						after,
					)
					const snapshot = input.inputRef.chapterSnapshotRef
					assert(snapshot, '制作中的任务应保留编辑前的章快照')
					expect(input.inputRef.inputChapterRevision).toBe(1)
					expect((await p.readFile(snapshot.path)).toString()).toContain(
						firstLine,
					)
					frozen ??= snapshot.contentId
					expect(snapshot.contentId).toBe(frozen)
					const applied = await h.call('editor.applyDraft', {
						...apply,
						choice: 'finish_old',
					})
					expect(applied).toMatchObject({
						decision: 'finish_old',
						executions: [],
					})
				}
			} finally {
				release.resolve()
			}
			await h.idle()
			const actual = p.database
				.prepare(
					"SELECT candidate_id,input_ref FROM asset_attempt WHERE asset_id='cg-stage' ORDER BY rowid",
				)
				.get()
			assert(typeof actual?.input_ref === 'string', '原稿候选必须保留绘制输入')
			expect(actual.candidate_id).toBeTruthy()
			expect(JSON.parse(actual.input_ref)).toMatchObject({
				inputChapterRevision: 1,
				chapterSnapshotRef: { contentId: frozen },
				styleSnapshotRef: { path: expect.any(String) },
			})
			const latest = (
				await p.readFile(projectFiles.scene(ref, sceneId))
			).toString()
			expect(latest).toContain('朝阳升起。')
			expect(latest).not.toContain('cg-stage')
			expect(p.store.getChapter(workId, chapterId)?.revision).toBe(3)
		},
		(p, _, mode) => {
			entered = Promise.withResolvers<void>()
			release = Promise.withResolvers<void>()
			return {
				beforeModel: async (_, role) => {
					if (role === 'director') {
						entered.resolve()
						await release.promise
					}
				},
				offlineTurn: (n, raw) => {
					const last = JSON.parse(raw).messages.at(-1)
					if (
						last.role !== 'tool' &&
						JSON.stringify(last).includes('art_direct') &&
						JSON.stringify(last).includes(chapterId)
					)
						return kernelSse('art_direct', {
							chapterId,
							summary: '雨夜用远景交代环境，让人物的动作成为画面重点。',
							scenes: [
								{
									sceneId,
									directives: [
										{ atLineId: 'aaaa', op: 'cg', asset: 'cg-stage' },
									],
									aftermath: [{ lineId: 'aaaa', mode: 'end' }],
									newAssets: [
										{
											id: 'cg-stage',
											kind: 'cg',
											name: '夜色',
											description: '夜色',
										},
									],
								},
							],
						})
					return assistant(n, raw)
				},
				imageEngine: artTransport(p, mode, () => 'draw').imageEngine,
			}
		},
	)
})
it('S36 / restart_new：只重启被列出的在途图，用新章快照真正绘制，不清掉现有可玩发布', async () => {
	let entered: PromiseWithResolvers<void>, release: PromiseWithResolvers<void>
	await replayScenario(
		async (h, p) => {
			const original = await publishChapter(p, ref, 'production', 1)
			expect(original.publication.playable).toBe(true)
			pending(p, 'cg-bridge')
			pending(p, 'cg-lake', 'ch-2')
			const batch = await startW2ScopeRework(h, {
				workId,
				actionKind: 'batch_redraw',
				targets: ['cg-bridge', 'cg-lake'],
				reason: '雨后的庭院',
			})
			let replacement: string, execution: string
			try {
				await entered.promise
				const { input, apply } = await editDuringProduction(
					h,
					1,
					firstLine,
					'一道彩虹。',
				)
				expect(input.inputRef).toMatchObject({
					assetId: 'cg-bridge',
					inputChapterRevision: 1,
				})
				expect(
					(await h.call('workflow.publication', { workId, chapterId }))
						.publicationId,
				).toBe(original.publication.publicationId)
				const done = await h.call('editor.applyDraft', {
					...apply,
					choice: 'restart_new',
				})
				expect(done.decision).toBe('restart_new')
				expect(done.executions).toHaveLength(1)
				expect(done.executions[0].executionId).not.toBe(input.executionId)
				expect(done.executions[0].inputRef.inputChapterRevision).toBe(2)
				replacement = done.batchIds[0]
				execution = done.executions[0].executionId
			} finally {
				release.resolve()
			}
			await h.idle()
			const targets = (await h.call('crew.rework.get', batch)).targets
			expect(targets.find((t) => t.targetId === 'cg-bridge')?.status).toBe(
				'stopped',
			)
			expect(targets.find((t) => t.targetId === 'cg-lake')?.status).toBe(
				'success',
			)
			const renewed = await h.call('crew.rework.get', {
				workId,
				batchId: replacement,
			})
			expect(renewed.targets).toMatchObject([
				{ targetId: 'cg-bridge', status: 'success', executionId: execution },
			])
			const actual = p.database
				.prepare(
					"SELECT input_ref,candidate_id FROM asset_attempt WHERE execution_id=? AND status='candidate'",
				)
				.get(execution)
			assert(
				typeof actual?.input_ref === 'string',
				'重启后的新执行应记录实际绘制输入',
			)
			expect(actual.candidate_id).toBeTruthy()
			const renewedInput = JSON.parse(actual.input_ref)
			expect(renewedInput.inputChapterRevision).toBe(2)
			expect(
				(await p.readFile(renewedInput.chapterSnapshotRef.path)).toString(),
			).toContain('一道彩虹。')
			expect(
				(await h.call('workflow.publication', { workId, chapterId })).playable,
			).toBe(true)
		},
		(p, _, mode) => {
			entered = Promise.withResolvers<void>()
			release = Promise.withResolvers<void>()
			return {
				beforeModel: async (_, role) => {
					if (role === 'painter') {
						entered.resolve()
						await release.promise
					}
				},
				offlineTurn: assistant,
				imageEngine: artTransport(p, mode, () => 'draw').imageEngine,
			}
		},
	)
})

it('S38 / S39：同类两图分别失败，同时提交原图与改画面，共用一个失败认领，不动另一张', async () => {
	await replayScenario(
		async (h, p) => {
			for (const id of ['cg-bridge', 'cg-lantern']) pending(p, id)
			await scene(
				p,
				'@cg cg-bridge\n: 桥头。 #aaaa\n@cg cg-lantern\n: 灯火。 #bbbb',
			)
			await plan(h, p)
			await start(h)
			const a = await failure(h, 'cg-bridge'),
				b = await failure(h, 'cg-lantern')
			expect(a.item.groupId).toBe(b.item.groupId)
			expect(a.item.itemId).not.toBe(b.item.itemId)
			expect(a.binding.failedAttemptId).not.toBe(b.binding.failedAttemptId)
			const { binding } = a
			const attempt = getAttempt(p, workId, binding.failedAttemptId)
			assert(
				a.item.decisionRef?.decisionKind === 'change_visual',
				'原图重试应与改画面竞争同一失败事项',
			)
			const change = bindDecision(a.item.decisionRef, {
				assetId: binding.assetId,
				failedAttemptId: binding.failedAttemptId,
				planRevision: attempt.input.planRevision,
			})
			const [retry, approve] = await Promise.all([
				h.call('workflow.asset.retry', { ...binding, mode: 'same' }),
				h.call('session.proposal.resolve', change),
			])
			expect(retry.claimId).toBe(approve.receipt.decisionId)
			expect(['same', 'change_visual']).toContain(retry.choice)
			expect(
				p.database
					.prepare(
						'SELECT claim_id,choice FROM asset_resolution WHERE failed_attempt_id=?',
					)
					.all(binding.failedAttemptId),
			).toEqual([{ claim_id: retry.claimId, choice: retry.choice }])
			await h.idle()
			expect((await failure(h, binding.assetId)).binding).toEqual({
				...binding,
				failedAttemptId: retry.attemptId,
			})
			expect(retry.attemptId).not.toBe(binding.failedAttemptId)
			expect((await failure(h, b.binding.assetId)).binding).toEqual(b.binding)
			expect(
				(await h.call('workflow.asset.usePlaceholder', binding)).receipt
					.claimId,
			).toBe(retry.claimId)
			const follow = getAttempt(p, workId, retry.attemptId)
			expect(follow.requestKey).not.toBe(attempt.requestKey)
			expect(
				p.database
					.prepare('SELECT count(*) AS n FROM asset_attempt WHERE asset_id=?')
					.get(binding.assetId)?.n,
			).toBe(2)
		},
		(p, _, mode) => ({ ...artTransport(p, mode), offlineTurn: assistant }),
	)
})
it('S40：跳过前景可发布而必需 CG 缺失仍阻塞，真实播放器只打开前者', () =>
	replayScenario(
		async (h, p) => {
			pending(p, 'cg-fog')
			pending(p, 'cg-gate', 'ch-2')
			await scene(p, '@fg cg-fog\n: 雾消散了。 #aaaa')
			await scene(p, '@cg cg-gate\n: 门开了。 #bbbb', 'ch-2')
			await plan(h, p)
			await start(h)
			const optional = await h.call(
				'workflow.asset.skip',
				(await failure(h, 'cg-fog')).binding,
			)
			const needed = await h.call(
				'workflow.asset.skip',
				(await failure(h, 'cg-gate')).binding,
			)
			expect(optional.publication).toMatchObject({
				published: true,
				playable: true,
				missingRefs: [],
			})
			expect(needed.publication).toMatchObject({
				published: false,
				playable: false,
				missingRefs: ['cg-gate'],
				publicationId: null,
			})
			const dataDir = join(p.root, '..', 'viewer')
			await mkdir(join(dataDir, 'projects'), { recursive: true })
			await writeFile(join(dataDir, 'projects', workId), p.root)
			await p.writeFile(projectFiles.chapterText(chapterId), '雾消散了。')
			await using viewer = w2CheckpointHost(dataDir)
			const first = await viewer.call('production.playerChapter', {
				workId,
				chapterId,
			})
			expect(first.publication).toEqual(optional.publication)
			expect(first.script).not.toContain('@fg')
			expect(first.script).toContain('雾消散了。')
			await expect(
				viewer.call('production.playerChapter', { workId, chapterId: 'ch-2' }),
			).rejects.toMatchObject({ code: 'unpublished' })
		},
		(p, _, mode) => ({ ...artTransport(p, mode), offlineTurn: assistant }),
	))

it('C38 / S44：逐笔核对实际出站、只读备料和无工具落笔，缓存读写分列，四维统计使用同一天界', async () => {
	await recorded(
		async ({ configure, call, start, project, requests, mode }) => {
			await configure()
			await call('writer.presets.save', { preset })
			await call('writer.presets.select', { workId, id: preset.id })
			expect(await start()).toMatchObject({ state: 'done' })
			const raw = await call('usage.list', { workId })
			const rows = raw.records.map((r) => r.usage)
			expect(rows).toHaveLength(3)
			expect(requests).toHaveLength(rows.length)
			expect(raw.totals).toMatchObject({
				requestCount: requests.length,
				cacheReadTokens: 3,
			})
			expect(rows.every((r) => r.requestCount === 1 && r.taskId)).toBe(true)
			expect(new Set(rows.map((r) => r.requestKey)).size).toBe(requests.length)
			expect(raw.totals.cacheWriteTokens).toBe(9)
			const traffic = requests.map(({ key, body }) => {
				if (!key || !('model' in body) || typeof body.model !== 'string')
					throw new Error('请求身份或模型缺失。')
				return textDispatch({ ...body, model: body.model }, key)
			})
			if (mode === 'record')
				expect(new Set(rows.map((r) => r.requestKey))).toEqual(
					new Set(traffic.map((r) => r.requestKey)),
				)
			checkWriter(
				traffic.filter(
					(t) => t.system?.includes('编剧') && t.system.includes('Writer'),
				),
				'offline-text',
			)
			const cross = rows.find((r) => r.chapterId === null)
			assert(cross, '用量统计应能单列跨章请求')
			expect(cross.role).toBe('archivist')
			const writer = rows.filter((r) => r.role === 'writer')
			expect(writer.map((r) => r.chapterId)).toEqual([chapterId, chapterId])
			const day = new Date(2026, 1, 28).getTime(),
				tomorrow = new Date(2026, 2, 1).getTime()
			const stamp = project.database.prepare(
				'UPDATE usage SET created_at=? WHERE request_key=?',
			)
			stamp.run(day, writer[0].requestKey)
			stamp.run(tomorrow - 1, writer[1].requestKey)
			stamp.run(tomorrow, cross.requestKey)
			for (const groupBy of ['work', 'chapter', 'model', 'role'] as const) {
				const report = await call('usage.list', {
					workId,
					groupBy,
					since: day,
					until: tomorrow,
					interval: 'day',
				})
				const groupKey = {
					work: workId,
					chapter: chapterId,
					model: 'offline-text',
					role: 'writer',
				}[groupBy]
				expect(report.totals).toMatchObject({
					requestCount: 2,
					cacheReadTokens: 3,
				})
				expect(report.groups).toMatchObject([{ groupKey, ...report.totals }])
				expect(report.buckets).toMatchObject([
					{ since: day, until: tomorrow, groupKey, ...report.totals },
				])
				expect(report.records.map((r) => r.usage.at)).toEqual([
					tomorrow - 1,
					day,
				])
			}
			expect(
				(
					await call('usage.workSpend', {
						workId,
						groupBy: 'chapter',
						since: tomorrow,
					})
				).groups,
			).toMatchObject([{ groupKey: null, requestCount: 1 }])
			const published = await call('workflow.publication', {
				workId,
				chapterId,
			})
			expect(published.playable).toBe(true)
			expect((await call('usage.list', { workId })).totals).toEqual(raw.totals)
			expect(requests).toHaveLength(3)
		},
		async (request, n) => {
			const reply = writerReply(request)
			if (n !== 2) return reply
			const wire = (await reply.text()).replace(
				'"total_tokens":27',
				'"total_tokens":27,"prompt_tokens_details":{"cached_tokens":3,"cache_write_tokens":9}',
			)
			return new Response(wire, { headers: reply.headers })
		},
	)
})

async function reviewAfterProduction(call: Call, workId: string) {
	await call('crew.stop', { workId })
	const before = await call('workflow.outline.get', { workId })
	const [first, second] = before.chapters
	const original = { workId, chapterId: first.chapterId }
	const saved = await call('production.playerChapter', original)
	const images = (await call('canvas.get', { workId, kind: 'illustrations' }))
		.illustrations
	assert(images?.length === 2, '回看前应有原书的两张插图')
	const proposal = await call('workflow.outline.propose', { workId })
	const item = await call('crew.item', { workId, itemId: proposal.itemId })
	assert(item.decisionRef, '回看目录提案应有可提交的决定')
	const selection = {
		baseRevisions: before.baseRevisions,
		moves: [
			{ workId, kind: 'chapter' as const, id: second.chapterId, afterId: null },
		],
		participation: [first, second].map((c, i) => ({
			workId,
			chapterId: c.chapterId,
			participatesInAdaptation: i === 1,
		})),
	}
	// A gate approval is not a signed review of the existing production.
	await expect(
		call('session.proposal.resolve', bindDecision(item.decisionRef, selection)),
	).rejects.toThrow('请先预览改编范围变化的影响')
	const stage = async (
		ownerId: string,
		content: CommandInput<'crew.draft.put'>['content'],
		baseRevision = before.baseRevisions[0].outlineRevision,
	) => {
		const { draft } = await call('crew.draft.put', {
			workId,
			kind: 'review',
			baseRevision,
			ownerId,
			content,
		})
		return { workId, draftId: draft.draftId }
	}
	const catalog = await stage('outline', { outline: selection })
	const prior = await call('workflow.stage.preview', catalog)
	expect(prior.targets).toContainEqual(
		expect.objectContaining({
			actualId: first.chapterId,
			steps: expect.arrayContaining([
				'chapter_write',
				'chapter_direct',
				'chapter_paint',
				'chapter_publish',
			]),
		}),
	)
	expect(prior.targets.some((t) => t.actualId === second.chapterId)).toBe(false)
	expect(prior.sceneIds).toEqual(saved.chapter.sceneIds)
	expect(prior.assetIds).toContain('corridor/day')
	expect(
		(await call('workflow.outline.get', { workId })).playerChapterIds,
	).toEqual([first.chapterId])
	const edits = images.map((i) => ({
		illustrationId: i.illustrationId,
		selected: !i.keep,
	}))
	const art = await stage('illustrations', { illustrations: edits })
	const preview = await call('workflow.stage.preview', art)
	expect(preview.diff.map((d) => d.field)).toEqual(
		edits.map((i) => i.illustrationId),
	)
	// Neither illustration was an input of the model-generated backgrounds.
	expect(preview.assetIds).toEqual([])
	expect(
		await call('workflow.stage.apply', {
			...art,
			impactRef: preview.impactRef,
		}),
	).toMatchObject({ writes: [{ kind: 'illustrations' }], executions: [] })
	await expect(
		call('workflow.stage.apply', { ...catalog, impactRef: prior.impactRef }),
	).rejects.toThrow('影响清单已变化')
	const impact = await call('workflow.stage.preview', catalog)
	expect(impact.impactRef).not.toBe(prior.impactRef)
	expect(
		await call('workflow.stage.apply', {
			...catalog,
			impactRef: impact.impactRef,
		}),
	).toMatchObject({ writes: [{ kind: 'outline', id: workId }], executions: [] })
	const result = await call('workflow.outline.get', { workId })
	expect(
		result.chapters.map((c) => [c.chapterId, c.participatesInAdaptation]),
	).toEqual([
		[second.chapterId, true],
		[first.chapterId, false],
	])
	expect(result.playerChapterIds).toEqual([second.chapterId])
	expect(result.firstChapterId).toBe(second.chapterId)
	expect(result.original.map((c) => c.chapterId)).toEqual([
		first.chapterId,
		second.chapterId,
	])
	assert(first.citation, '目录重排前应保留首章出处')
	expect(
		(
			await call('source.resolveCitation', {
				workId,
				citation: first.citation,
			})
		).highlights[0].chapterId,
	).toBe(first.chapterId)
	const kept = (await call('canvas.get', { workId, kind: 'illustrations' }))
		.illustrations
	assert(kept?.length === images.length, '取舍变更不应丢失插图')
	for (const image of images)
		expect(
			kept.find((i) => i.illustrationId === image.illustrationId),
		).toMatchObject({ keep: !image.keep, chapterId: image.chapterId })
	expect(
		(await call('crew.chapters', { workId })).rows.map((c) => c.chapterId),
	).toEqual([second.chapterId])
	const restore = await stage(
		'outline',
		{
			outline: {
				baseRevisions: result.baseRevisions,
				participation: [{ ...original, participatesInAdaptation: true }],
			},
		},
		result.baseRevisions[0].outlineRevision,
	)
	const again = await call('workflow.stage.preview', restore)
	await call('workflow.stage.apply', { ...restore, impactRef: again.impactRef })
	const returned = await call('production.playerChapter', original)
	expect(returned.publication).toEqual(saved.publication)
	expect(returned.script).toBe(saved.script)
}

it('G3 / 22：用三章 TXT 验证全局播放默认值重开、作品稀疏覆盖和制作计划同步', async () => {
	const root = await mkdtemp(join(tmpdir(), 'w2-settings-'))
	const data = join(root, 'data')
	try {
		let bookId: string
		const playerDefaults = {
			textMillisecondsPerCharacter: 36,
			autoPlaySpeedMultiplier: 1.75,
			fontSize: 21,
			dialogueOpacity: 0.6,
			dialogueStyle: 'glass' as const,
			skipRead: true,
			fullscreen: true,
		}
		{
			await using host = w2CheckpointHost(data)
			await host.call('config.update', {
				playerDefaults,
				creationDefaults: { requirements: '初版', outputResolution: '4K' },
			})
			const book = await host.call('import.file', {
				sourcePath: resolve('tests/fixtures/real-short-book/short-book.txt'),
				title: '纸鸢渡',
				folder: root,
				encoding: 'utf-8',
			})
			if (book.status !== 'ready') throw new Error('三章短篇导入失败。')
			bookId = book.workId
			const { total, chapters } = await host.call('workflow.outline.get', {
				workId: bookId,
			})
			expect(total).toBe(3)
			expect(chapters[0].title).toContain('风起')
			const settings = await host.call('workSettings.get', { workId: bookId })
			const patch = { requirements: '保留纸鸢的细节。', fidelityReview: false }
			const key = { workId: bookId, revision: settings.revision, patch }
			const chosen = await host.call('workSettings.save', key)
			expect(chosen.overrides).not.toHaveProperty('outputResolution')
			await expect(host.call('workSettings.save', key)).rejects.toMatchObject({
				code: 'stale_revision',
			})
			await host.call('config.update', {
				creationDefaults: { requirements: '新版', outputResolution: '2K' },
			})
		}
		await using reopened = w2CheckpointHost(data)
		expect(await reopened.call('config.get', {})).toMatchObject({
			playerDefaults,
		})
		const key = { workId: bookId }
		const effective = await reopened.call('workSettings.get', key)
		expect(effective.settings).toMatchObject({
			requirements: '保留纸鸢的细节。',
			outputResolution: '2K',
			fidelityReview: false,
		})
		const workflow = await reopened.call('workflow.get', key)
		expect(workflow.planRevision).toBe(effective.planRevision)
		expect(
			workflow.steps.find((s) => s.kind === 'chapter_review')?.enabled,
		).toBe(false)
	} finally {
		await rm(root, { recursive: true, force: true })
	}
})

it('G3 / 20：调序只列实际使用旧前章的衔接，已发布剧本及章身份不变', () =>
	replayScenario(
		async (h, p) => {
			await plan(h, p, { paint: false })
			const { steps } = await h.call('workflow.get', { workId })
			await h.call('workflow.update', {
				workId,
				scopeKind: 'work',
				steps: steps.map(({ stepId, role, enabled, gate }) => ({
					stepId,
					role,
					gate,
					enabled: stepId === 'chapter_write' || enabled,
				})),
			})
			const queue = await start(h)
			expect(queue.entries.find((e) => e.workId === workId)?.state).toBe('done')
			expect(h.requests.some((raw) => raw.includes('上一章（ch-1）末尾'))).toBe(
				true,
			)
			const old = await h.call('workflow.outline.get', { workId })
			const order = [chapterId, 'ch-2']
			const snapshots = () =>
				Promise.all(
					order.map((id) =>
						h.call('workflow.publication', { workId, chapterId: id }),
					),
				)
			const before = await snapshots()
			expect(before.every((s) => s.playable)).toBe(true)
			const { draft } = await h.call('crew.draft.put', {
				workId,
				ownerId: 'outline',
				kind: 'review',
				baseRevision: old.baseRevisions[0].outlineRevision,
				content: {
					outline: {
						baseRevisions: old.baseRevisions,
						moves: [{ kind: 'chapter', workId, id: 'ch-2', afterId: null }],
					},
				},
			})
			const key = { workId, draftId: draft.draftId }
			const impact = await h.call('workflow.stage.preview', key)
			expect(impact.targets).toMatchObject([
				{ originalId: 'ch-2', actualId: 'ch-2', steps: ['continuity'] },
			])
			expect(impact.assetIds).toEqual([])
			expect(impact.sceneIds).toEqual([])
			const count = h.requests.length
			await h.call('workflow.stage.apply', {
				...key,
				impactRef: impact.impactRef,
			})
			expect(
				(await h.call('workflow.outline.get', { workId })).playerChapterIds,
			).toEqual(['ch-2', chapterId])
			expect(await snapshots()).toEqual(before)
			expect(h.requests).toHaveLength(count)
		},
		() => ({
			offlineTurn: (n, raw) =>
				raw.includes('# 编剧（Writer）')
					? textSse('scene 旧桥\nsource p0001-p0001\n\n: 桥下的灯火。 #aaaa')
					: assistant(n, raw),
		}),
	))

it('G3/20：真实注册表按修订验收标记提案，拒绝项不入库', async () => {
	const root = await tempdir('nl-w2-marks-')
	try {
		using project = await makeProject(join(root, 'book'))
		await project.writeFile(
			projectFiles.chapterText(chapterId),
			'灯下，雨声渐远。',
		)
		const dataDir = join(root, 'host')
		await mkdir(join(dataDir, 'projects'), { recursive: true })
		await writeFile(join(dataDir, 'projects', workId), project.root)
		await using host = w2CheckpointHost(dataDir)
		const { call } = host
		const target = { workId, chapterId }
		const before = await call('editor.open', target)
		const glow = { name: 'glow', css: 'color: #ffa;', perChar: true }
		const fade = { name: 'fade', css: 'opacity: 0.8;', perChar: false }
		using seed = await Project.open(project.root)
		await replaceMarkSuggestions(seed, volumeId, target, [glow, fade])
		const pending = await call('editor.snapshot', target)
		expect(pending.chapter.markSuggestions).toEqual([
			{ id: expect.any(String), ...glow },
			{ id: expect.any(String), ...fade },
		])
		expect(pending.settings.customMarks).not.toHaveProperty('glow')
		const [glowSuggestion, fadeSuggestion] = pending.chapter.markSuggestions
		const request = { ...target, editorId: before.editorId }
		const first = {
			...request,
			suggestionId: glowSuggestion.id,
			decision: 'accept' as const,
		}
		await expect(
			call('editor.resolveMark', {
				...first,
				expectedRevision: before.chapter.revision,
			}),
		).rejects.toMatchObject({ code: 'stale_revision' })
		const accepted = await call('editor.resolveMark', {
			...first,
			expectedRevision: pending.chapter.revision,
		})
		expect(accepted.markSuggestions).toEqual([fadeSuggestion])
		const second = {
			...request,
			suggestionId: fadeSuggestion.id,
			decision: 'reject' as const,
		}
		const rejected = await call('editor.resolveMark', {
			...second,
			expectedRevision: accepted.revision,
		})
		expect(rejected.markSuggestions).toEqual([])
		await expect(
			call('editor.resolveMark', {
				...second,
				expectedRevision: rejected.revision,
			}),
		).rejects.toMatchObject({ code: 'not_found' })
		await call('editor.close', { ...target, editorId: before.editorId })
		const reopened = await call('editor.open', target)
		expect(reopened.chapter).toEqual(rejected)
		expect(reopened.settings.customMarks).toMatchObject({
			glow: { css: glow.css, perChar: true },
		})
		expect(reopened.settings.customMarks).not.toHaveProperty('fade')
		expect(reopened.settingsRevision).not.toBe(before.settingsRevision)
	} finally {
		await rm(root, { recursive: true, force: true })
	}
})

it('G3/20：真实注册表取消正在生成的选场改写，不留下提案或改变正式场景', async () => {
	const seen = Promise.withResolvers<void>()
	const release = Promise.withResolvers<void>()
	// Give strict replay a deterministic cancellation window. In record mode
	// the third request is deliberately held at the local HTTP boundary.
	vi.stubEnv('NL_REPLAY_DELAY_MS', '1200')
	await recorded(
		async ({ call, mode, project }) => {
			const target = { workId, chapterId }
			const file = projectFiles.scene(ref, sceneId)
			const before = await project.readFile(file)
			await project.writeFile(
				projectFiles.chapterText(chapterId),
				'灯下，雨声渐远。',
			)
			const { chapter } = await call('editor.snapshot', target)
			const request = {
				...target,
				sceneId,
				instruction: '把这场改成夜雨。',
				expectedRevision: chapter.revision,
			}
			const completed = await call('editor.rewriteScene', request)
			expect(completed.sceneId).toBe(sceneId)
			const original = await call('editor.pendingResults', target)
			expect(original.results).toHaveLength(1)
			const control = new AbortController()
			const observed = call(
				'editor.rewriteScene',
				request,
				control.signal,
			).then(
				(value) => ({ outcome: 'returned', value }),
				(error) => ({ outcome: 'rejected', error }),
			)
			try {
				if (mode === 'record') {
					const outcome = await Promise.race([
						seen.promise.then(() => 'request started'),
						observed.then((result) => JSON.stringify(result)),
					])
					expect(outcome).toBe('request started')
				} else
					await expect
						.poll(
							() =>
								project.database
									.prepare(
										"SELECT count(*) AS n FROM task_execution WHERE work_id=? AND status='running'",
									)
									.get(workId)?.n,
							{ interval: 10, timeout: 1000 },
						)
						.toBe(1)
				control.abort(new Error('W2 创作者停止改写'))
				const result = await observed
				expect(result.outcome).toBe('rejected')
				expect(JSON.stringify(result)).not.toContain('proposalId')
				expect(await call('editor.pendingResults', target)).toEqual(original)
				expect(await project.readFile(file)).toEqual(before)
			} finally {
				control.abort()
				release.resolve()
				await observed
			}
		},
		async (request, n) => {
			if (n === 3) {
				seen.resolve()
				await release.promise
			}
			return writerReply(request)
		},
	)
})

it('G3 / 20：签名排除在途章时，restart_new 终止旧链且不再为不参与章派工', async () => {
	let active: PromiseWithResolvers<void>, release: PromiseWithResolvers<void>
	await replayScenario(
		async (h, p) => {
			const saved = await publishChapter(p, ref, 'production', 1)
			pending(p, 'cg-old')
			const batch = await startW2ScopeRework(h, {
				workId,
				actionKind: 'batch_redraw',
				targets: ['cg-old'],
				reason: '重新上色',
			})
			try {
				await active.promise
				const { baseRevisions } = await h.call('workflow.outline.get', {
					workId,
				})
				const { draft } = await h.call('crew.draft.put', {
					workId,
					kind: 'review',
					ownerId: 'outline',
					baseRevision: baseRevisions[0].outlineRevision,
					content: {
						outline: {
							baseRevisions,
							participation: [
								{ workId, chapterId, participatesInAdaptation: false },
							],
						},
					},
				})
				const key = { workId, draftId: draft.draftId }
				const impact = await h.call('workflow.stage.preview', key)
				expect(impact.affectedTasks).toMatchObject([
					{
						batchId: batch.batchId,
						inputRef: { chapterId, assetId: 'cg-old' },
					},
				])
				const apply = { ...key, impactRef: impact.impactRef }
				await expect(h.call('workflow.stage.apply', apply)).rejects.toThrow(
					'仅有在途影响',
				)
				expect(
					await h.call('workflow.stage.apply', {
						...apply,
						choice: 'restart_new',
					}),
				).toMatchObject({
					batchIds: [],
					executions: [],
					decision: 'restart_new',
				})
			} finally {
				release.resolve()
			}
			await h.idle()
			expect((await h.call('crew.rework.get', batch)).targets[0].status).toBe(
				'stopped',
			)
			expect(
				(await h.call('workflow.outline.get', { workId })).playerChapterIds,
			).toEqual(['ch-2'])
			expect(
				(await h.call('workflow.publication', { workId, chapterId }))
					.publicationId,
			).toBe(saved.publication.publicationId)
			expect(h.requests).toHaveLength(0)
		},
		(p, _, mode) => {
			active = Promise.withResolvers<void>()
			release = Promise.withResolvers<void>()
			return {
				beforeModel: async (_, role) => {
					if (role === 'painter') {
						active.resolve()
						await release.promise
					}
				},
				offlineTurn: assistant,
				imageEngine: artTransport(p, mode, () => 'draw').imageEngine,
			}
		},
	)
})
