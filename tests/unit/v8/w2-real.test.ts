import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { expect, it, vi } from 'vitest'
import type { CommandOutput } from '../../../packages/creator/src/contract'
import { realRunDirectory } from '../../e2e-real/credential-safety'
import { failureMessage, secretValues } from '../../e2e-real/evidence'
import { bindDecision } from '../../fixtures/crew-decisions'
import {
	acceptVisual,
	type Call,
	capture,
	checkRequests,
	configure,
	creator,
	nextGate,
	published,
	type Sent,
} from '../../fixtures/v8-w2/recording'

async function exportSessions(call: Call, workId: string) {
	const sessions = []
	let cursor: string | null = null
	do {
		const list: CommandOutput<'session.list'> = await call('session.list', {
			workId,
			...(cursor ? { cursor } : {}),
		})
		for (const { sessionId } of list.sessions) {
			const pages = []
			let beforeSeq: number | null = null
			do {
				const page: CommandOutput<'session.get'> = await call('session.get', {
					workId,
					sessionId,
					...(beforeSeq ? { beforeSeq } : {}),
				})
				pages.push(page)
				beforeSeq = page.nextBeforeSeq
			} while (beforeSeq !== null)
			sessions.push({ sessionId, pages: pages.reverse() })
		}
		cursor = list.nextCursor
	} while (cursor !== null)
	return sessions
}

// Explicit opt-in only. This observes live dispatch without replaying,
// substituting or modifying requests. Never serialize headers, URLs or config.
it('W2 本机真实模型：原创三章 TXT 经命令注册表制作、发布首章并导出请求和会话', async () => {
	if (process.env.NL_REAL !== '1' || process.env.NL_REPLAY)
		throw new Error('实跑须设置 NL_REAL=1 并清除 NL_REPLAY。')
	const out = process.env.NL_REAL_EVIDENCE
	if (!out) throw new Error('请指定 NL_REAL_EVIDENCE。')
	const { key, origin, baseUrl, redact } = secretValues()
	if (!key || !origin) throw new Error('未设置测试供应商的地址和密钥。')
	const root = await mkdtemp(join(realRunDirectory(), 'w2-'))
	const requests: Sent[] = []
	const send = globalThis.fetch
	const save = (name: string, data: unknown) =>
		writeFile(join(out, name), redact(JSON.stringify(data, null, 2)) + '\n', {
			mode: 0o600,
		})
	const observe: typeof fetch = async (input, init) => {
		const req = new Request(
			input instanceof Request ? input.clone() : input,
			init,
		)
		if (
			req.method === 'POST' &&
			/\/(?:chat\/completions|images\/(?:generations|edits))$/.test(
				new URL(req.url).pathname,
			)
		)
			requests.push(await capture(req))
		return send(input, init)
	}
	try {
		await mkdir(out, { recursive: true, mode: 0o700 })
		vi.stubGlobal('fetch', observe)
		await using runtime = creator(join(root, 'application'))
		const { call } = runtime
		await configure(call, baseUrl, key, {
			fast: process.env.NL_REAL_FAST_MODEL,
		})
		const book = await call('import.file', {
			sourcePath: resolve('tests/fixtures/real-short-book/short-book.txt'),
			title: '纸鸢渡',
			folder: root,
			encoding: 'utf-8',
		})
		if (book.status !== 'ready')
			throw new Error('导入未完成：' + JSON.stringify(book))
		const { workId } = book
		try {
			await call('workflow.applyPreset', { workId, preset: 'default' })
			await call('crew.start', { workId })
			const first = await nextGate(call, workId)
			expect(first.decisionRef.decisionKind).toBe('outline')
			const outline = await call('workflow.outline.get', { workId })
			expect(outline.total).toBe(3)
			expect(outline.firstChapterId).toBe(outline.chapters[0].chapterId)
			await call(
				'session.proposal.resolve',
				bindDecision(first.decisionRef, {
					baseRevisions: outline.baseRevisions,
				}),
			)
			let gate = await nextGate(call, workId)
			// 这本短篇首章有人物，不能用「只批准画风」证明造型交付。
			const firstChapter = outline.chapters[0]
			const required: string[] = []
			let cursor: string | null = null
			do {
				const page: CommandOutput<'bibleAssets.list'> = await call(
					'bibleAssets.list',
					{
						workId,
						volumeId: firstChapter.volumeId,
						throughChapterId: firstChapter.chapterId,
						domain: 'character',
						...(cursor ? { cursor } : {}),
					},
				)
				for (const person of page.bible.character.filter((c) => c.major)) {
					const looks = person.costumes?.length
						? person.costumes.map((c) => c.id)
						: ['default']
					for (const look of looks) required.push(`${person.id}/${look}`)
				}
				cursor = page.nextCursor
			} while (cursor)
			expect(required.length).toBeGreaterThan(0)
			const accepted = []
			while (gate.decisionRef.decisionKind !== 'playtest') {
				expect(
					(await call('usage.list', { workId })).records.some(
						(r) => r.usage.role === 'writer',
					),
				).toBe(false)
				accepted.push(await acceptVisual(call, gate))
				gate = await nextGate(call, workId)
			}
			expect(accepted.map((part) => part.kind)).toContain('style')
			expect(accepted[0].kind).toBe('style')
			expect(
				accepted
					.slice(1)
					.map((p) => `${p.characterId}/${p.outfitId}`)
					.sort(),
			).toEqual(required.sort())
			const { publication } = await published(call, gate)
			await save('publication.json', { workId, publication, accepted })
		} finally {
			// Persist failures as well. The request-level rows from task 25,
			// not session summaries, are the billing record.
			const usage = await call('usage.list', { workId })
			await save('requests.json', {
				workId,
				requests,
				records: usage.records,
				totals: usage.totals,
			})
			const sessions = await exportSessions(call, workId)
			await save('sessions.json', { workId, sessions })
			expect(sessions.length).toBeGreaterThan(0)
		}
		const usage = await call('usage.list', { workId })
		expect(usage.totals.requestCount).toBe(requests.length)
		checkRequests(
			requests,
			usage.records.map((row) => row.usage),
		)
	} catch (error) {
		throw new Error(redact(failureMessage(error)))
	} finally {
		vi.unstubAllGlobals()
		await rm(root, { recursive: true, force: true })
	}
})
