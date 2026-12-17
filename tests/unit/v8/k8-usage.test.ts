import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import sharp from 'sharp'
import { assert, expect, it } from 'vitest'
import { textSse } from '../../fixtures/kernel-sse'
import { assistant, chapterId, pending, workId } from '../../fixtures/v8-k6'
import { workB } from '../../fixtures/work-packages/series'
import { draft, recorded, writerReply } from '../../fixtures/writer-runtime'

it('C38 S44 R:621 · 核对所有实际文本下发、跨章单列、只记录缓存读取，时间边界与汇总使用同一批事实', () =>
	recorded(
		async ({ configure, start, call, project, requests, dataDir, mode }) => {
			await configure()
			expect(await start()).toMatchObject({ state: 'done' })
			const raw = await call('usage.list', { workId })
			expect(requests).toHaveLength(3)
			const keys = requests.map((r) => r.key)
			expect(new Set(keys).size).toBe(3)
			expect(keys).not.toContain('')
			expect(raw.totals).toEqual({
				requestCount: 3,
				unreportedRequestCount: 1,
				inputTokens: 8,
				outputTokens: 7,
				cacheReadTokens: 3,
				imageCount: 0,
			})
			const rows = raw.records.map((r) => r.usage)
			expect(
				rows.every(
					(r) => r.taskId && r.requestCount === 1 && r.kind === 'text',
				),
			).toBe(true)
			expect(
				rows.filter((r) => r.role === 'writer').map((r) => r.chapterId),
			).toEqual([chapterId, chapterId])
			const archivist = rows.find((r) => r.role === 'archivist')
			assert(archivist, '跨章用量应有资料员请求')
			expect(archivist).toMatchObject({
				chapterId: null,
				inputTokens: 0,
				unreported: true,
				outputTokens: 0,
			})
			const db = project.database
			const actual = db
				.prepare(
					'SELECT u.request_key FROM usage u JOIN model_request m ON m.request_key=u.request_key',
				)
				.all()
			expect(actual).toHaveLength(keys.length)
			if (mode === 'record')
				expect(new Set(actual.map((r) => r.request_key))).toEqual(new Set(keys))
			expect(new Set(actual.map((r) => r.request_key))).toEqual(
				new Set(raw.records.map((r) => r.id)),
			)
			expect(raw.records.every((r) => r.id === r.usage.requestKey)).toBe(true)
			const columns = db
				.prepare('PRAGMA table_info(usage)')
				.all()
				.map((r) => r.name)
			expect(columns).toEqual(
				expect.arrayContaining(['request_key', 'task_id', 'chapter_id']),
			)
			expect(JSON.stringify([raw, columns])).not.toMatch(
				/price|cost|billing|cache.?write|金额|计价/iu,
			)
			expect(
				db
					.prepare('PRAGMA index_list(usage)')
					.all()
					.map((r) => r.name),
			).toEqual(
				expect.arrayContaining([
					'idx_usage_created',
					'idx_usage_work_created',
					'idx_usage_chapter_created',
					'idx_usage_task_created',
				]),
			)
			// 已交付的同一个 request_key 不能用新数字覆盖，重看成品也不产生下发。
			const settled = rows.find((r) => r.cacheReadTokens > 0)
			assert(settled, '重复记账前应有已结算的缓存读取记录')
			project.store.recordUsage({
				...settled,
				workId,
				connection: settled.connection ?? '',
				inputTokens: 8000,
			})
			expect((await call('usage.workSpend', { workId })).totals).toEqual(
				raw.totals,
			)
			const since = new Date(2026, 1, 28).getTime(),
				until = new Date(2026, 2, 1).getTime()
			const update = db.prepare(
				'UPDATE usage SET created_at=? WHERE request_key=?',
			)
			const writer = rows.filter((r) => r.role === 'writer')
			update.run(since, writer[0].requestKey)
			update.run(until - 1, writer[1].requestKey)
			update.run(until, archivist.requestKey)
			for (const groupBy of ['work', 'model', 'chapter', 'role'] as const) {
				const filter = {
					workId,
					since,
					until,
					groupBy,
					interval: 'day' as const,
				}
				const list = await call('usage.list', filter)
				expect(list).toEqual(await call('usage.workSpend', filter))
				expect(list.totals).toEqual({
					requestCount: 2,
					inputTokens: 8,
					outputTokens: 7,
					cacheReadTokens: 3,
					imageCount: 0,
				})
				const groupKey = {
					work: workId,
					model: 'offline-text',
					chapter: chapterId,
					role: 'writer',
				}[groupBy]
				expect(list.groups).toMatchObject([{ groupKey, ...list.totals }])
				expect(list.buckets).toMatchObject([
					{ since, until, groupKey, ...list.totals },
				])
				expect(list.records.map((r) => r.usage.at)).toEqual([until - 1, since])
			}
			const months = await call('usage.list', {
				model: 'offline-text',
				groupBy: 'chapter',
				interval: 'month',
			})
			expect(months.buckets).toMatchObject([
				{
					workId,
					groupKey: chapterId,
					since: new Date(2026, 1, 1).getTime(),
					until,
					requestCount: 2,
				},
				{ workId, groupKey: null, since: until, requestCount: 1 },
			])
			// 原始 HTTP 的第三个响应明确上报 0；和首个没有 usage 的响应不是同一状态。
			const reportedZero = rows.find(
				(r) => r.role === 'writer' && r.inputTokens === 0,
			)
			assert(reportedZero, '需要供应商确实上报的零收据')
			expect(reportedZero).toMatchObject({
				inputTokens: 0,
				outputTokens: 0,
				cacheReadTokens: 0,
			})
			expect(reportedZero).not.toHaveProperty('unreported')
			update.run(until + 1, reportedZero.requestKey)
			const mixed = await call('usage.list', {
				workId,
				since: until,
				groupBy: 'model',
			})
			for (const counts of [mixed.totals, ...mixed.groups, ...mixed.buckets])
				expect(counts).toMatchObject({
					requestCount: 2,
					unreportedRequestCount: 1,
					inputTokens: 0,
				})
			const onlyMissing = await call('usage.workSpend', {
				workId,
				since: until,
				until: until + 1,
			})
			expect(onlyMissing.totals).toMatchObject({
				requestCount: 1,
				unreportedRequestCount: 1,
			})
			const onlyZero = await call('usage.list', { workId, since: until + 1 })
			expect(onlyZero.totals).toEqual({
				requestCount: 1,
				inputTokens: 0,
				outputTokens: 0,
				cacheReadTokens: 0,
				imageCount: 0,
			})
			expect((await call('usage.list', { model: 'absent' })).records).toEqual(
				[],
			)
			expect((await call('usage.list', { workId: workB })).records).toEqual([])
			await writeFile(
				join(dataDir, 'projects', workB),
				join(dataDir, '不存在') + '\n迁走的工程',
			)
			expect((await call('usage.list', {})).unreadableProjects).toMatchObject([
				{ projectId: workB, title: '迁走的工程', reason: 'moved' },
			])
		},
		async (r, n) => {
			const reply = writerReply(r)
			const body = (await reply.text()).replace(
				/,"usage":\{[^}]+\}/u,
				n === 1
					? ''
					: n === 2
						? ',"usage":{"prompt_tokens":20,"completion_tokens":7,"total_tokens":27,"prompt_tokens_details":{"cached_tokens":3,"cache_write_tokens":9}}'
						: ',"usage":{"prompt_tokens":0,"completion_tokens":0,"total_tokens":0}',
			)
			return new Response(body, { headers: reply.headers })
		},
	))

it('C38 · 原画模型发送与收到张数分开，真实工具产生的图片请求属于同一章制作任务', () =>
	recorded(
		async ({ configure, start, call, project, requests }) => {
			pending(project, 'cg-bridge')
			await configure({ paint: true })
			const result = await start()
			const report = await call('usage.list', { workId, groupBy: 'model' })
			expect(
				requests.filter((r) => r.path.includes('/images/')),
				JSON.stringify([result, requests.map((r) => r.path), report.totals]),
			).toHaveLength(1)
			expect(report.totals).toMatchObject({
				requestCount: requests.length,
				imageCount: 1,
			})
			const image = report.records.find((r) => r.usage.kind === 'image')?.usage
			assert(image?.taskId, '图片请求应归到具体制作任务')
			expect(image).toMatchObject({
				chapterId,
				role: 'painter',
				model: 'offline-image',
				imageCount: 1,
				inputTokens: 18,
				outputTokens: 31,
				requestCount: 1,
			})
			expect(
				report.records.some(
					(r) =>
						r.usage.role === 'painter' &&
						r.usage.kind === 'text' &&
						r.usage.taskId === image.taskId,
				),
			).toBe(true)
			expect(
				report.groups.find((g) => g.groupKey === 'offline-image'),
			).toMatchObject({ imageCount: 1, requestCount: 1 })
			expect(result).toMatchObject({ state: 'done' })
		},
		async (r, n) => {
			if (r.path.includes('/images/')) {
				const png = await sharp({
					create: {
						width: 1536,
						height: 864,
						channels: 3,
						background: '#598db7',
					},
				})
					.png()
					.toBuffer()
				return Response.json({
					data: [{ b64_json: png.toString('base64') }],
					usage: { input_tokens: 18, output_tokens: 31, total_tokens: 49 },
				})
			}
			const system = JSON.stringify(r.body.messages[0])
			if (system.includes('Writer）'))
				return textSse(draft.replace(': 雨中', '@cg cg-bridge\n: 雨中'))
			if (r.body.tools?.some((t) => t.function.name === 'art_paint'))
				return assistant(n, JSON.stringify(r.body))
			return writerReply(r)
		},
	))

it('真实鉴权失败下发仍计一次，显式重试生成新请求；已交付的尾轮不再重发', () =>
	recorded(
		async ({ call, project, requests }) => {
			const {
				session: { sessionId },
			} = await call('session.open', {
				workId,
				role: 'producer',
				anchorKind: 'work',
				anchorId: workId,
			})
			const { entry } = await call('session.send', {
				workId,
				sessionId,
				text: '列出需要协助的事项',
			})
			const key = {
				workId,
				sessionId,
				tailEntryId: entry.entryId,
				interruptedExecutionId: entry.executionId,
			}
			await expect
				.poll(() => project.store.getSession(sessionId)?.status)
				.toBe('error')
			expect((await call('usage.list', { workId })).totals).toMatchObject({
				requestCount: 1,
				inputTokens: 0,
				outputTokens: 0,
			})
			await call('session.retry', key)
			await expect
				.poll(() => project.store.getSession(sessionId)?.status)
				.toBe('done')
			await expect(call('session.retry', key)).rejects.toThrow()
			const rows = await call('usage.list', { workId })
			expect(rows.totals).toMatchObject({
				requestCount: 2,
				inputTokens: 20,
				outputTokens: 7,
			})
			expect(new Set(rows.records.map((r) => r.id)).size).toBe(2)
			expect(
				rows.records.every(
					(r) => r.usage.taskId === entry.entryId && r.usage.chapterId === null,
				),
			).toBe(true)
			expect(requests).toHaveLength(2)
			expect(requests[0].key).not.toBe(requests[1].key)
		},
		(_r, n) =>
			n === 1
				? Response.json(
						{ error: { message: '凭据失效', type: 'invalid_request_error' } },
						{ status: 401 },
					)
				: textSse('已列清单。'),
	))
