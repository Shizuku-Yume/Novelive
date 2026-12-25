import { once } from 'node:events'
import { writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { join } from 'node:path'
import { buffer } from 'node:stream/consumers'
import type { CommandInput } from '@novelive/creator/contract'
import { expect, test } from '@playwright/test'
import { kernelSse, textSse } from '../fixtures/kernel-sse'
import { callCreator } from './support/project'
import { configureCrew, onStudio } from './support/studio'

test('S14 / S15：六卷查找、引用、四种出处经拆合调序后回到原段', async () => {
	test.setTimeout(240000)
	const info = test.info()
	await onStudio(info, async (page, { workId, projectDir, seriesId }, shot) => {
		page.setDefaultTimeout(15000)
		const button = (name: string) =>
			page.getByRole('button', { name, exact: true })
		const openSource = async () => {
			await button('设定集').click()
			await page.getByRole('tab', { name: '原文', exact: true }).click()
		}
		const reader = page.locator('[data-testid=reader]:visible')
		const marks = reader.locator('mark')
		const source = await callCreator(page, 'bibleAssets.sourcePage', { workId })
		const chosen = source.items[1]
		const endpoints = {
			chapterId: chosen.chapterId,
			paragraphId: chosen.paragraphId,
		}
		const root = info.outputPath('studio')
		for (let i = 3; i <= 6; i++) {
			const title = '卷册 ' + i
			const sourcePath = join(root, title + '.txt')
			const chapters = Array.from(
				{ length: 6 },
				(_, j) =>
					'第' +
					(j + 1) +
					'章 潮汐' +
					(j + 1) +
					'\n\n' +
					(i === 6 && j === 4 ? '蓝风信子开在窗台。' : '木门被微风推开。'),
			).join('\n\n')
			await writeFile(sourcePath, '第' + i + '卷 ' + title + '\n\n' + chapters)
			const result = await callCreator(page, 'import.file', {
				folder: join(root, 'projects'),
				sourcePath,
				title,
				encoding: 'utf-8',
				join: { projectDir, seriesId },
			})
			expect(result.status).toBe('joined')
		}
		const series = await callCreator(page, 'crew.series', { workId })
		expect(series.totals.volumes).toBe(6)
		expect(series.totals.chapters).toBeGreaterThan(20)
		await openSource()
		await expect(reader.locator('[data-reading-width="720"]')).toBeVisible()
		const paragraph = reader.locator('[data-paragraph]').nth(1)
		await expect(paragraph).toHaveText(chosen.text)
		await shot('source-reader')
		await expect(reader.getByRole('searchbox')).toHaveCount(0)
		await button('搜索全系列原文').click()
		await expect(reader.getByRole('searchbox')).toBeFocused()
		await page.keyboard.press('Escape')
		await page.keyboard.press('Control+f')
		await expect(reader.getByRole('searchbox')).toBeFocused()
		await reader.getByRole('searchbox').fill('蓝风信子')
		await reader.getByRole('button', { name: /蓝风信子/ }).click()
		await expect(marks).toHaveText('蓝风信子开在窗台。')
		await shot('bible-source-search')
		await button('返回').click()
		await expect(reader.getByRole('searchbox')).toHaveValue('蓝风信子')
		await button('结束搜索').click()
		await reader
			.getByRole('button', { name: /旧校舍走廊/ })
			.first()
			.click()
		await expect(paragraph).toHaveText(chosen.text)
		const select = () =>
			paragraph.evaluate((el) => {
				const range = document.createRange()
				if (!el.firstChild) throw new Error('Missing paragraph text')
				range.setStart(el.firstChild, 3)
				range.setEnd(el.firstChild, 7)
				const selection = document.getSelection()
				selection?.removeAllRanges()
				selection?.addRange(range)
			})
		await select()
		await expect(page.getByTestId('source-selection')).toBeVisible()
		await button('查出处').click()
		await expect(marks).toHaveText(chosen.text.slice(3, 7))
		await reader
			.getByRole('button', { name: /旧校舍走廊/ })
			.first()
			.click()
		await expect(marks).toHaveCount(0)
		// The only stand-in is a local provider. Imports, message turns, table revisions,
		// stable source anchors, reindexing and all write transactions run in creator.
		const replies: Response[] = []
		const requests: string[] = []
		const server = createServer(async (req, res) => {
			const data = await buffer(req)
			requests.push(data.toString())
			const next = replies.shift()
			if (!next) {
				res.writeHead(500).end()
				return
			}
			res
				.writeHead(200, { 'Content-Type': 'text/event-stream' })
				.end(await next.text())
		})
		server.listen(0, '127.0.0.1')
		await once(server, 'listening')
		try {
			const address = server.address()
			if (!address || typeof address === 'string')
				throw new Error('Local provider unavailable')
			await configureCrew(page, 'http://127.0.0.1:' + address.port)
			replies.push(textSse('已记录选区。'))
			await select()
			await button('引用给制作组').click()
			const panel = page.getByTestId('shell-session')
			await expect(panel.getByTestId('session-compose')).toContainText(
				chosen.text.slice(3, 7),
			)
			await panel.getByRole('textbox').fill('请核对这段。')
			await panel.getByRole('button', { name: '发送', exact: true }).click()
			await expect(panel.getByTestId('timeline')).toContainText('已记录选区。')
			const { session } = await callCreator(page, 'session.open', {
				workId,
				role: 'writer',
				anchorKind: 'chapter',
				anchorId: chosen.chapterId,
				origin: 'user',
			})
			const history = async (id: string) =>
				(await callCreator(page, 'session.get', { workId, sessionId: id }))
					.entries
			const quote = (await history(session.sessionId)).findLast(
				(e) => e.messageRole === 'user',
			)?.citations?.[0]
			const actual = await callCreator(page, 'source.captureCitation', {
				workId,
				from: { ...endpoints, offset: 3 },
				to: { ...endpoints, offset: 7 },
			})
			expect(quote).toMatchObject({
				citation: actual,
				excerpt: chosen.text.slice(3, 7),
			})
			expect(requests.join('')).toContain(chosen.text.slice(3, 7))
			await shot('bible-source-citation', panel)
			await panel.getByTestId('source-link').first().click()
			await expect(marks).toHaveText(chosen.text.slice(3, 7))
			await reader.getByRole('button', { name: '返回', exact: true }).click()
			await expect(panel.getByTestId('timeline')).toContainText('已记录选区。')
			await page.keyboard.press('Escape')
			async function turn(text: string, name: string, args: unknown) {
				const review = name === 'review_submit'
				const { session } = await callCreator(page, 'session.open', {
					workId,
					role: review ? 'reviewer' : 'archivist',
					anchorKind: review ? 'chapter' : 'import',
					anchorId: review ? chosen.chapterId : chosen.anchor.importId,
					origin: 'user',
				})
				replies.push(kernelSse(name, args), textSse(text + '完成。'))
				await callCreator(page, 'session.send', {
					workId,
					sessionId: session.sessionId,
					text,
				})
				await expect
					.poll(async () => (await history(session.sessionId)).at(-1)?.text)
					.toEqual(text + '完成。')
				return session
			}
			await turn('核对人物', 'bible_write', {
				collection: 'character',
				entry: {
					id: 'yao',
					name: '遥',
					aliases: [],
					status: 'confirmed',
					evidence: [endpoints],
				},
			})
			await turn('核对术语', 'bible_write', {
				collection: 'glossary',
				entry: {
					id: 'rain',
					original: '石阶',
					written: 'Steps',
					category: '地点',
					status: 'confirmed',
				},
			})
			const review = await turn('核对雨声', 'review_submit', {
				chapterId: chosen.chapterId,
				verdict: 'revise',
				summary: '原文有雨声。守卫挥手放行，是下一幕的伏笔。',
				issues: [
					{
						category: 'fidelity',
						severity: 'major',
						sourceParagraphId: chosen.paragraphId,
						description: '湿润的石阶',
						suggestion: '保留雨声',
					},
				],
			})
			const reviewRef = (await history(review.sessionId))
				.flatMap((e) => e.card?.fields ?? [])
				.find((field) => field.citation)?.citation
			expect(reviewRef).toEqual(chosen.citation)
			const citations = (
				await callCreator(page, 'bibleAssets.list', { workId })
			).citations
			expect(citations?.map((c) => c.kind)).toEqual([
				'evidence',
				'term',
				'translation',
			])
			type Outline = NonNullable<
				CommandInput<'crew.draft.put'>['content']['outline']
			>
			async function revise(plan: Omit<Outline, 'baseRevisions'>) {
				const { baseRevisions } = await callCreator(
					page,
					'workflow.outline.get',
					{ workId },
				)
				const { draft } = await callCreator(page, 'crew.draft.put', {
					kind: 'review',
					workId,
					ownerId: 'outline',
					baseRevision: baseRevisions[0].outlineRevision,
					content: { outline: { ...plan, baseRevisions } },
				})
				const id = { workId, draftId: draft.draftId }
				const { impactRef } = await callCreator(
					page,
					'editor.previewImpact',
					id,
				)
				await callCreator(page, 'editor.applyDraft', { ...id, impactRef })
			}
			await revise({
				changes: [
					{
						kind: 'split',
						workId,
						chapterId: chosen.chapterId,
						newChapterId: 'ch9001',
						title: '雨声',
						before: chosen.citation,
					},
				],
			})
			await revise({
				changes: [
					{
						kind: 'merge',
						workId,
						chapterId: 'ch9001',
						nextChapterId: 'ch0002',
					},
				],
			})
			await revise({
				moves: [{ kind: 'chapter', workId, id: 'ch9001', afterId: null }],
			})
			for (const citation of [
				...(citations ?? []).map((c) => c.citation),
				reviewRef,
				actual,
			]) {
				if (!citation) throw new Error('Missing reference')
				const answer = await callCreator(page, 'source.resolveCitation', {
					workId,
					citation,
					returnRoute: { workId, view: 'source' },
				})
				expect(answer.highlights[0]).toMatchObject({
					anchor: chosen.anchor,
					chapterId: 'ch9001',
					chapterSeq: 1,
				})
				expect(answer.returnRoute).toEqual({ workId, view: 'source' })
			}
			await button('剧本').click()
			await openSource()
			await expect(
				reader.getByRole('button', { name: /旧校舍走廊/ }).first(),
			).toHaveAccessibleName(/^第一章 旧校舍走廊/)
			await button('出处索引').click()
			for (const label of ['设定依据 遥', '术语 石阶', '译名 Steps']) {
				await reader.getByRole('button', { name: label, exact: true }).click()
				await expect(marks).toHaveText(
					label === '设定依据 遥' ? chosen.text : '石阶',
				)
				await expect(
					reader.getByRole('heading', { name: '雨声', exact: true }),
				).toHaveText('雨声')
				if (label === '译名 Steps') await shot('bible-source-highlight')
				await button('返回').click()
				await expect(
					reader.getByRole('button', { name: label, exact: true }),
				).toBeVisible()
			}
			await page.getByRole('button', { name: /空闲成员/ }).click()
			await page
				.getByTestId('studio-crew-scroll')
				.getByRole('button', { name: /审稿/ })
				.click()
			const reviewTimeline = panel.getByTestId('timeline')
			const conclusion = reviewTimeline
				.locator('[data-sender="system"]')
				.filter({
					hasText: '审校需修改',
				})
			const checkConclusion = async () => {
				await expect(reviewTimeline).toContainText('核对雨声完成。')
				await expect(conclusion).toHaveCount(1)
				await expect(conclusion).toContainText(
					'共 1 项（严重 0 / 主要 1 / 轻微 0）',
				)
				await expect(conclusion).toContainText(
					'审稿评语：原文有雨声。守卫挥手放行，是下一幕的伏笔。',
				)
			}
			await checkConclusion()
			await conclusion.getByTestId('source-link').click()
			await expect(marks).toHaveText(chosen.text)
			await expect(
				reader.getByRole('heading', { name: '雨声', exact: true }),
			).toBeVisible()
			await button('返回').click()
			await checkConclusion()
			expect(replies).toHaveLength(0)
		} finally {
			server.close()
			server.closeAllConnections()
		}
	})
})
