import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { SessionSummaryDto } from '@novelive/creator/contract'
import { expect, type Locator, type Page, test } from '@playwright/test'
import {
	openInstalledSecondChapter,
	openPlaytest,
} from './support/player-paths'
import { callCreator, publishV8Chapter } from './support/project'
import { holdTurn } from './support/source-turn'
import { localCrew, onStudio } from './support/studio'

function evidence(name: string, value: unknown) {
	return test.info().attach(name, {
		body: JSON.stringify(value, null, 2),
		contentType: 'application/json',
	})
}
function discussion(page: Page, workId: string) {
	const panel = page.getByTestId('shell-session')
	const composer = panel.getByTestId('session-compose')
	const field = composer.getByRole('textbox')
	const button = (name: string) =>
		page.getByRole('button', { name, exact: true })
	const close = async () => {
		await page.keyboard.press('Escape')
		await expect(panel).toHaveCount(0)
	}
	const draft = async (ownerId: string) =>
		(
			await callCreator(page, 'crew.draft.get', {
				workId,
				kind: 'session',
				ownerId,
				baseRevision: 0,
			})
		).draft
	const session = async (
		role: SessionSummaryDto['role'],
		anchorKind: SessionSummaryDto['anchorKind'],
		anchorId: string,
	) => {
		const { sessions } = await callCreator(page, 'session.list', {
			workId,
			role,
			anchorKind,
			anchorId,
		})
		expect(sessions).toHaveLength(1)
		expect(sessions[0]).toMatchObject({ workId, role, anchorKind, anchorId })
		return sessions[0].sessionId
	}
	const history = (sessionId: string) =>
		callCreator(page, 'session.get', { workId, sessionId })
	return { composer, field, button, close, draft, session, history }
}

async function selectText(text: Locator, from: number, to: number) {
	await text.evaluate(
		(element, { from, to }) => {
			const node = element.firstChild
			if (!node) throw new Error('未找到设定文字')
			document.getSelection()?.setBaseAndExtent(node, from, node, to)
		},
		{ from, to },
	)
}

test('G4-2 / C01 · @按起草对象转交，切页不换绑；画师、监修和资料员各回自然会话', async () => {
	await onStudio(test.info(), async (page, { workId }) => {
		await publishV8Chapter(page, workId)
		const { button, field, composer, close, session, history, draft } =
			discussion(page, workId)
		const { bible } = await callCreator(page, 'bibleAssets.list', { workId })
		const alice = bible.character[0]
		const place = bible.location[0]
		const server = await localCrew(page)
		const wire = await holdTurn(page, server.baseUrl)
		try {
			wire.release()
			await button('设定集').click()
			await button('让制作组改').click()
			await expect(composer).toContainText(alice.name)
			const producer = await session('producer', 'work', workId)
			const tab = (name: string) =>
				page.getByRole('tab', { name, exact: true }).click()
			const send = async (
				role: SessionSummaryDto['role'],
				anchorKind: SessionSummaryDto['anchorKind'],
				anchorId: string,
				text: string,
				focus: { kind: string; id: string; label: string },
			) => {
				const start = wire.requests.length
				await button('发送').click()
				await expect
					.poll(
						async () =>
							(
								await callCreator(page, 'session.list', {
									workId,
									role,
									anchorKind,
									anchorId,
								})
							).sessions.length,
					)
					.toBe(1)
				const id = await session(role, anchorKind, anchorId)
				await expect
					.poll(async () =>
						(await history(id)).entries.findLast(
							(row) => row.messageRole === 'user',
						),
					)
					.toMatchObject({
						text,
						focus,
						page: { view: 'bible', workId },
					})
				await expect
					.poll(async () => (await history(id)).session.status)
					.toBe('done')
				const request = wire.requests
					.slice(start)
					.map((raw) =>
						JSON.parse(raw).messages.findLast(
							(row: { role: string }) => row.role === 'user',
						),
					)
					.map((message) => JSON.stringify(message))
				const user = request.find(
					(body) =>
						body.includes(text) && body.includes(`定位：${focus.label}`),
				)
				expect(user).toBeDefined()
				const { session: resolved } = await history(id)
				await evidence(`g4-76-${role}`, {
					role: resolved.role,
					anchorKind: resolved.anchorKind,
					anchorId: resolved.anchorId,
					request: user,
				})
				await expect.poll(() => draft(producer)).toBeNull()
				await close()
			}
			await field.fill('@画师 修改这套衣服')
			await expect
				.poll(async () => (await draft(producer))?.content)
				.toMatchObject({
					text: '@画师 修改这套衣服',
					focus: { kind: 'character', id: alice.id },
				})
			await close()
			await tab('地点')
			await expect(page.getByTestId('bible-main')).toContainText(
				place.description,
			)
			await button('让制作组改').click()
			await expect(field).toHaveValue('@画师 修改这套衣服')
			await send('painter', 'character', alice.id, '修改这套衣服', {
				kind: 'character',
				id: alice.id,
				label: alice.name,
			})
			await button('让制作组改').click()
			await expect(composer).toContainText(place.name)
			await field.fill('@美术监修 核对这处窗户的光影')
			await send('art_supervisor', 'location', place.id, '核对这处窗户的光影', {
				kind: 'location',
				id: place.id,
				label: place.name,
			})
			await button('让制作组改').click()
			await field.fill('@资料员 核对地点名字')
			await send('archivist', 'bible', workId, '核对地点名字', {
				kind: 'location',
				id: place.id,
				label: place.name,
			})
		} finally {
			await wire.close()
			await server.close()
		}
	})
})

test('G4-3 · 同场引用不输入即落盘，重开、追加、退回设置和仅引文发送', async () => {
	await onStudio(test.info(), async (page, { workId }, shot) => {
		await publishV8Chapter(page, workId)
		const { button, composer, field, close, draft, session, history } =
			discussion(page, workId)
		const server = await localCrew(page)
		const wire = await holdTurn(page, server.baseUrl)
		try {
			await button('剧本').click()
			const line = page
				.getByTestId('script')
				.getByRole('textbox', { name: '第 2 行', exact: true })
			await expect(line).toHaveValue(/你终于来了/)
			await line.click()
			await line.press('Control+a')
			await button('引用到对话').click()
			await expect(composer).toContainText('你终于来了')
			await close()
			const writer = await session('writer', 'chapter', 'ch0001')
			const first = await draft(writer)
			expect(first?.content).toMatchObject({
				page: { view: 'script', chapterId: 'ch0001' },
				focus: { kind: 'scene', chapterId: 'ch0001' },
				citations: [
					{
						excerpt: expect.stringContaining('你终于来了'),
						target: { kind: 'sentence', id: '0002' },
					},
				],
			})
			await button('讨论这一场').click()
			await expect(composer).toContainText('你终于来了')
			await expect(field).toHaveValue('')
			await line.click()
			await line.press('Home')
			await line.press('ArrowRight')
			await line.press('Shift+ArrowRight')
			await line.press('Shift+ArrowRight')
			const toolbar = page.getByTestId('script-selection')
			await expect(toolbar).toBeVisible()
			const panel = page.getByTestId('shell-session')
			await expect(panel).toBeVisible()
			const right = await toolbar.evaluate(
				(el) => el.getBoundingClientRect().right,
			)
			expect(right).toBeLessThanOrEqual(
				await panel.evaluate((el) => el.getBoundingClientRect().left),
			)
			await button('引用到对话').click()
			await expect
				.poll(async () => (await draft(writer))?.content.citations?.length)
				.toBe(2)
			await expect(field).toHaveValue('')
			const second = await draft(writer)
			expect(second?.draftId).toBe(first?.draftId)
			expect(second?.content.citations).toEqual([
				first?.content.citations?.[0],
				expect.objectContaining({
					excerpt: '终于',
					startOffset: 1,
					endOffset: 3,
					target: expect.objectContaining({ kind: 'sentence', id: '0002' }),
				}),
			])
			await button('这个成员的设置').click()
			await button('返回会话').click()
			await expect(composer).toContainText('终于')
			expect(await draft(writer)).toEqual(second)
			expect(wire.requests).toHaveLength(0)
			await shot('g4-76-script-draft', composer)
			await button('发送').click()
			await wire.wait()
			const user = JSON.parse(wire.requests[0]).messages.findLast(
				(row: { role: string }) => row.role === 'user',
			)
			expect(JSON.stringify(user)).toContain('你终于来了')
			expect(JSON.stringify(user)).toMatch(/：终于(?:\\n|")/)
			wire.release()
			await expect
				.poll(async () => (await history(writer)).session.status)
				.toBe('done')
			await expect.poll(() => draft(writer)).toBeNull()
			const sent = (await history(writer)).entries.findLast(
				(entry) => entry.messageRole === 'user',
			)
			expect(sent?.citations).toEqual(second?.content.citations)
			await evidence('g4-76-script', {
				first: first?.content,
				second: second?.content,
				request: user,
				saved: sent?.citations,
			})
		} finally {
			await wire.close()
			await server.close()
		}
	})
})

test('G4-3 / 82 · 台词选区追加到本作当前草稿，未打开会话时默认编剧', async () => {
	await onStudio(test.info(), async (page, { workId, secondWorkId }) => {
		await publishV8Chapter(page, workId)
		const { button, composer, field, close, draft, session } = discussion(
			page,
			workId,
		)
		const other = discussion(page, secondWorkId)
		const panel = page.getByTestId('shell-session')
		const toolbar = page.getByTestId('script-selection')
		const line = page
			.getByTestId('script')
			.getByRole('textbox', { name: '第 2 行', exact: true })
		const select = async (from: number, to: number, action: string) => {
			await line.click()
			await line.press('Home')
			for (let i = 0; i < from; i++) await line.press('ArrowRight')
			for (let i = from; i < to; i++) await line.press('Shift+ArrowRight')
			await toolbar.getByRole('button', { name: action, exact: true }).click()
		}
		const draftText = '请保留门外的雨声'
		const citation = (
			excerpt: string,
			startOffset: number,
			endOffset: number,
			chapterId = 'ch0001',
		) => ({
			excerpt,
			startOffset,
			endOffset,
			target: { kind: 'sentence', chapterId, id: '0002' },
		})
		await button('剧本').click()
		await expect(line).toHaveValue(/你终于来了/)
		await select(1, 3, '问制作组')
		await expect(
			panel.getByRole('heading', { name: '制片', exact: true }),
		).toBeVisible()
		await expect(field).toBeFocused()
		await expect(composer).toContainText('终于')
		const producer = await session('producer', 'work', workId)
		await field.fill(draftText)
		await expect
			.poll(async () => (await draft(producer))?.content.text)
			.toBe(draftText)
		const first = await draft(producer)
		expect(first).toMatchObject({
			ownerId: producer,
			workId,
			content: {
				text: draftText,
				page: { workId, view: 'script', chapterId: 'ch0001' },
				focus: { kind: 'scene', chapterId: 'ch0001' },
				citations: [citation('终于', 1, 3)],
			},
		})
		const { sessions: writers } = await callCreator(page, 'session.list', {
			workId,
			role: 'writer',
			anchorKind: 'chapter',
			anchorId: 'ch0001',
		})
		expect(writers).toHaveLength(1)
		const writer = writers[0].sessionId
		expect(await draft(writer)).toBeNull()

		await select(3, 5, '引用到对话')
		await expect(
			panel.getByRole('heading', { name: '制片', exact: true }),
		).toBeVisible()
		await expect(field).toHaveValue(draftText)
		await expect(composer).toContainText('来了')
		const appended = await draft(producer)
		expect(appended).toMatchObject({
			draftId: first?.draftId,
			ownerId: producer,
			workId,
			content: {
				text: draftText,
				page: first?.content.page,
				focus: first?.content.focus,
				citations: [first?.content.citations?.[0], citation('来了', 3, 5)],
			},
		})
		expect(await draft(writer)).toBeNull()

		const { volumes } = await callCreator(page, 'crew.series', { workId })
		const second = volumes
			.flatMap((v) => v.works)
			.find((w) => w.workId === secondWorkId)
		const next = second?.chapters[0]
		if (!next) throw new Error('第二部作品没有章节')
		const offline = await localCrew(page)
		try {
			await callCreator(page, 'workflow.applyPreset', {
				workId: secondWorkId,
				preset: 'full_auto',
			})
			await callCreator(page, 'crew.start', {
				workId: secondWorkId,
				autoStart: true,
			})
			await expect
				.poll(
					async () => {
						const { chapter } = await callCreator(page, 'editor.snapshot', {
							workId: secondWorkId,
							chapterId: next.chapterId,
						})
						return chapter.scenes.map((s) => s.nvs).join('\n')
					},
					{ timeout: 75_000 },
				)
				.toContain('你终于来了')
			await callCreator(page, 'crew.stop', { workId: secondWorkId })
		} finally {
			await offline.close()
		}

		// 剧本目录可直接选同系列另一部作品，会话面板仍打开。
		const otherChapter = page.locator(
			'[data-chapter-id="' + secondWorkId + ':' + next.chapterId + '"]',
		)
		await otherChapter
			.getByRole('button', { name: new RegExp(next.title) })
			.click()
		await expect(otherChapter).toHaveAttribute('data-active', 'true')
		await expect(line).toHaveValue(/你终于来了/)
		await expect(field).toHaveValue(draftText)
		await select(2, 4, '引用到对话')
		await expect(
			panel.getByRole('heading', { name: '编剧', exact: true }),
		).toBeVisible()
		await expect(field).toHaveValue('')
		await expect(composer).toContainText('于来')
		const otherWriter = await other.session('writer', 'chapter', next.chapterId)
		const otherDraft = await other.draft(otherWriter)
		expect(otherDraft).toMatchObject({
			workId: secondWorkId,
			ownerId: otherWriter,
			content: {
				page: {
					workId: secondWorkId,
					view: 'script',
					chapterId: next.chapterId,
				},
				citations: [citation('于来', 2, 4, next.chapterId)],
			},
		})
		expect(await draft(producer)).toEqual(appended)
		expect(await draft(writer)).toBeNull()
		await close()
		await select(5, 6, '引用到对话')
		await expect(
			panel.getByRole('heading', { name: '编剧', exact: true }),
		).toBeVisible()
		await expect(composer).toContainText('。')
		const defaultDraft = await other.draft(otherWriter)
		expect(defaultDraft).toMatchObject({
			draftId: otherDraft?.draftId,
			content: {
				citations: [
					otherDraft?.content.citations?.[0],
					citation('。', 5, 6, next.chapterId),
				],
			},
		})

		await select(1, 3, '问制作组')
		await expect(
			panel.getByRole('heading', { name: '制片', exact: true }),
		).toBeVisible()
		await expect(composer).toContainText('终于')
		const otherProducer = await other.session('producer', 'work', secondWorkId)
		const asked = await other.draft(otherProducer)
		expect(asked).toMatchObject({
			workId: secondWorkId,
			ownerId: otherProducer,
			content: { citations: [citation('终于', 1, 3, next.chapterId)] },
		})
		expect(await other.draft(otherWriter)).toEqual(defaultDraft)
		expect(await draft(producer)).toEqual(appended)
		await evidence('g4-82-routing', {
			first,
			appended,
			otherDraft,
			defaultDraft,
			asked,
		})
	})
})

test('G4-3 · 设定选区可问可引用；只追加原文，不覆盖已有文字和焦点', async () => {
	await onStudio(test.info(), async (page, { workId, projectDir }, shot) => {
		await publishV8Chapter(page, workId, { artwork: true })
		const { button, composer, field, close, draft, session } = discussion(
			page,
			workId,
		)
		const { bible, volumeId } = await callCreator(page, 'bibleAssets.list', {
			workId,
		})
		const { revision } = await callCreator(page, 'crew.overview', { workId })
		const alice = bible.character[0]
		const place = bible.location[0]
		await button('设定集').click()
		const pane = page.getByTestId('bible-main')
		const tools = page.getByTestId('bible-selection')
		await expect(tools).toHaveCount(0)
		await selectText(
			pane.getByText('冷静细致、温和坚定', { exact: true }),
			0,
			4,
		)
		await expect(tools.getByRole('button', { name: '问制作组' })).toBeVisible()
		await shot('g4-76-bible-select')
		await tools.getByRole('button', { name: '问制作组' }).click()
		await expect(field).toBeFocused()
		await expect(composer).toContainText('冷静细致')
		const producer = await session('producer', 'work', workId)
		await field.fill('保留原本的气质')
		await expect
			.poll(async () => (await draft(producer))?.content.text)
			.toBe('保留原本的气质')
		const picture = await pane.screenshot()
		await composer.locator('input[type=file]').setInputFiles({
			name: 'character.png',
			mimeType: 'image/png',
			buffer: picture,
		})
		await expect
			.poll(async () => (await draft(producer))?.content.attachmentPaths)
			.toHaveLength(1)
		await expect(button('图片附件')).toBeVisible()
		await shot('g4-76-bible-attachment', composer)
		const original = await draft(producer)
		expect(original?.content).toMatchObject({
			page: { workId, view: 'bible' },
			focus: { kind: 'character', id: alice.id, label: alice.name },
			citations: [
				{
					excerpt: '冷静细致',
					startOffset: 0,
					endOffset: 4,
					label: expect.stringContaining(alice.name),
					target: { kind: 'character', id: alice.id, revision, volumeId },
				},
			],
		})
		await close()
		await page.getByRole('tab', { name: '地点', exact: true }).click()
		await selectText(pane.getByText(place.description, { exact: true }), 2, 6)
		await tools.getByRole('button', { name: '引用到对话' }).click()
		await expect(field).toHaveValue('保留原本的气质')
		await expect(composer).toContainText(place.description.slice(2, 6))
		await close()
		const after = await draft(producer)
		expect(after?.draftId).toBe(original?.draftId)
		expect(after?.content).toEqual({
			...original?.content,
			citations: [
				original?.content.citations?.[0],
				expect.objectContaining({
					excerpt: place.description.slice(2, 6),
					startOffset: 2,
					endOffset: 6,
					label: expect.stringContaining(place.name),
					target: expect.objectContaining({
						kind: 'location',
						id: place.id,
						revision,
						volumeId,
					}),
				}),
			],
		})
		await button('让制作组改').click()
		await expect(composer).toContainText('冷静细致')
		await expect(composer).toContainText(place.description.slice(2, 6))
		await expect(field).toHaveValue('保留原本的气质')
		await expect(button('图片附件')).toBeVisible()
		const thumbnail = button('图片附件').locator('img')
		await expect(thumbnail).toBeVisible()
		await expect
			.poll(() =>
				thumbnail.evaluate((image: HTMLImageElement) => image.naturalWidth),
			)
			.toBeGreaterThan(0)
		await shot('g4-76-bible-reopened', composer)
		const path = after?.content.attachmentPaths?.[0]
		if (!path) throw new Error('切换对象后丢失原始截图附件')
		expect((await readFile(join(projectDir, path))).equals(picture)).toBe(true)
		await button('图片附件').hover()
		await button('移除图片').click()
		await expect
			.poll(async () => (await draft(producer))?.content)
			.toEqual({ ...after?.content, attachmentPaths: [] })
		await expect(button('图片附件')).toHaveCount(0)
		await shot('g4-76-bible-draft', composer)
		await evidence('g4-76-bible', {
			first: original?.content,
			second: after?.content,
		})
	})
})

test('G4-3 · 工程右键问这一句、拖选引用不推进；安装作品只有菜单', async () => {
	await onStudio(
		test.info(),
		async (page, fixture, shot) => {
			const { workId } = fixture
			await publishV8Chapter(page, workId, { artwork: true })
			const { button, composer, field, close, draft, session } = discussion(
				page,
				workId,
			)
			const display = page.locator('.nl-player-text .nl-text-display')
			const text = page.locator('.nl-player-text')
			const player = page.locator('.nl-player')
			const tools = page.getByTestId('player-selection')
			const glyph = (index: number) =>
				display.locator('[data-glyph]').nth(index)
			const rightClickDialogue = async () => {
				const hit = await glyph(1).boundingBox()
				if (!hit) throw new Error('未找到对白字形')
				await page.mouse.click(hit.x + hit.width / 2, hit.y + hit.height / 2, {
					button: 'right',
				})
			}
			await openPlaytest(page)
			await expect(text).toHaveAttribute('data-text-finished', 'true')
			await page.keyboard.press('PageDown')
			await expect(display).toContainText('你终于来了')
			await expect(text).toHaveAttribute('data-text-finished', 'true')
			const sceneId = await player.getAttribute('data-scene-id')
			const chapterId = 'ch0001',
				sentenceId = '0002'
			const { chapterRevision: revision, publicationId } = await callCreator(
				page,
				'workflow.publication',
				{ workId, chapterId },
			)
			await expect(tools).toHaveCount(0)
			await expect(glyph(1)).toHaveCSS('pointer-events', 'auto')
			await rightClickDialogue()
			await expect(
				tools.getByRole('button', { name: '问这一句' }),
			).toBeVisible()
			await expect(button('返回书库')).toHaveCount(0)
			await tools.getByRole('button', { name: '问这一句' }).click()
			await expect(field).toBeFocused()
			await expect(composer).toContainText('你终于来了')
			await close()
			const drag = async (from: number, to: number) => {
				const start = await glyph(from).boundingBox()
				const end = await glyph(to).boundingBox()
				if (!start || !end) throw new Error('未找到可选台词')
				await page.mouse.move(start.x + 1, start.y + start.height / 2)
				await page.mouse.down()
				await page.mouse.move(end.x + end.width - 1, end.y + end.height / 2, {
					steps: 10,
				})
				await page.mouse.up()
			}
			await drag(2, 4)
			await expect(
				tools.getByRole('button', { name: '问制作组' }),
			).toBeVisible()
			await expect(player).toHaveAttribute('data-sentence-id', sentenceId)
			await shot('g4-76-player-select')
			await tools.getByRole('button', { name: '引用到对话' }).click()
			await expect(composer).toContainText('于来了')
			const producer = await session('producer', 'work', workId)
			await close()
			const saved = await draft(producer)
			expect(saved?.content).toMatchObject({
				page: {
					workId,
					view: 'player',
					chapterId,
					publicationRef: {
						chapterId,
						chapterRevision: revision,
						publicationId,
					},
				},
				focus: {
					kind: 'sentence',
					id: sentenceId,
					chapterId,
					sceneId,
					sentenceId,
					objectRevision: revision,
				},
				citations: [
					{
						excerpt: '于来了',
						startOffset: 2,
						endOffset: 5,
						target: {
							kind: 'sentence',
							id: sentenceId,
							chapterId,
							sceneId,
							revision,
						},
					},
				],
			})
			await drag(4, 5)
			await tools.getByRole('button', { name: '问制作组' }).click()
			await expect(field).toBeFocused()
			await expect(player).toHaveAttribute('data-sentence-id', sentenceId)
			const next = await draft(producer)
			expect(next?.draftId).toBe(saved?.draftId)
			expect(next?.content.citations).toEqual([
				saved?.content.citations?.[0],
				expect.objectContaining({
					excerpt: '了。',
					startOffset: 4,
					endOffset: 6,
				}),
			])
			await shot('g4-76-player-draft', composer)
			await close()
			await evidence('g4-76-player', {
				first: saved?.content,
				second: next?.content,
			})
			await page.locator('.nl-player-stage').click({ button: 'right' })
			await expect(button('返回书库')).toBeVisible()
			await button('返回游戏').click()
			await openInstalledSecondChapter(page, fixture, shot)
			await expect(text).toHaveAttribute('data-text-finished', 'true')
			await rightClickDialogue()
			await expect(button('返回书库')).toBeVisible()
			await expect(tools).toHaveCount(0)
			await expect(button('问这一句')).toHaveCount(0)
		},
		undefined,
		{ libraryHost: true },
	)
})
