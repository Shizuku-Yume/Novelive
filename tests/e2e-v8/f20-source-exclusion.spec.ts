import { once } from 'node:events'
import { writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { join } from 'node:path'
import { buffer } from 'node:stream/consumers'
import { expect, test } from '@playwright/test'
import { kernelSse, textSse } from '../fixtures/kernel-sse'
import { callCreator } from './support/project'
import { configureCrew, onStudio } from './support/studio'

test('F20 · 从制作台请制片删除三项，不并章、不串到续卷', async () => {
	await onStudio(
		test.info(),
		async (page, { workId, secondWorkId }, shot) => {
			const outline = (id: string) =>
				callCreator(page, 'workflow.outline.get', { workId: id })
			const before = await outline(workId)
			const other = await outline(secondWorkId)
			expect(before.total).toBe(10)
			const chapters = [0, 1, 9].map((i) => {
				const { volumeId, chapterId, title } = before.chapters[i]
				return { volumeId, chapterId, title }
			})
			// 仅离线提供模型输出；会话、工具调用、原文、目录和续卷都由真实 Creator 处理。
			const replies = [
				kernelSse('source_read', {}),
				kernelSse('source_edit_volumes', {
					action: 'exclude_chapters',
					chapters,
				}),
				textSse('请核对变更。'),
			]
			const requests: string[] = []
			const server = createServer(async (req, res) => {
				requests.push((await buffer(req)).toString())
				const next = replies.shift()
				if (!next) {
					res.writeHead(500).end()
					return
				}
				res
					.writeHead(200, { 'content-type': 'text/event-stream' })
					.end(await next.text())
			})
			server.listen(0, '127.0.0.1')
			await once(server, 'listening')
			try {
				const addr = server.address()
				if (!addr || typeof addr === 'string') throw new Error('离线服务未启动')
				await configureCrew(page, `http://127.0.0.1:${addr.port}`)
				await page.getByRole('button', { name: /空闲成员/ }).click()
				await page
					.getByTestId('studio-crew-scroll')
					.getByRole('button', { name: /制片/ })
					.click()
				const panel = page.getByTestId('shell-session')
				await panel
					.getByTestId('session-compose')
					.getByRole('textbox')
					.fill('删除封面、简介和后记，不要合并到序章、终章。')
				await panel.getByRole('button', { name: '发送', exact: true }).click()
				await expect(panel.getByTestId('timeline')).toContainText(
					'请核对变更。',
				)
				await panel.getByRole('button', { name: /查阅 1.*写入 1/ }).click()
				await panel.getByRole('button', { name: '排除章节' }).click()
				await expect(panel.getByTestId('timeline')).toContainText(
					'目录由 10 章变为 7 章',
				)
				const board = page.getByTestId('chapter-board')
				await expect(board).toContainText('序章')
				await expect(board).toContainText('终章')
				await expect(board).not.toContainText(/封面|简介|后记/)
				expect(requests).toHaveLength(3)
				const listing = JSON.parse(requests[1]).messages.at(-1).content
				for (const chapter of chapters)
					expect(listing).toContain(JSON.stringify(chapter))
				expect(JSON.parse(requests[2]).messages.at(-1).content).toContain(
					'目录由 10 章变为 7 章',
				)
				const after = await outline(workId)
				expect(after.chapters).toEqual(
					before.chapters.slice(2, 9).map((c, i) => ({ ...c, seq: i + 1 })),
				)
				expect(after.original).toEqual(before.original)
				// 每份目录快照都带全系列基版：首卷只增一次，续卷基版和全部内容都不变。
				const baseRevisions = before.baseRevisions.map((b) =>
					b.workId === workId
						? { ...b, outlineRevision: b.outlineRevision + 1 }
						: b,
				)
				expect(after.baseRevisions).toEqual(baseRevisions)
				expect(await outline(secondWorkId)).toEqual({ ...other, baseRevisions })
				await shot('f20-exclusion', panel)
			} finally {
				server.close()
			}
		},
		async (root) => {
			const source = join(root, '十章.txt')
			const names = [
				'封面',
				'简介',
				'序章',
				'雨中的提灯',
				'旧桥',
				'花园',
				'灯光',
				'门外',
				'终章',
				'后记',
			]
			await writeFile(
				source,
				names
					.map((name, i) => `第${i + 1}章 ${name}\n\n${name}独有的原文。`)
					.join('\n\n'),
			)
			return source
		},
	)
})
