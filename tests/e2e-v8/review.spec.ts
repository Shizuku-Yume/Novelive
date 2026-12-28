import { writeFile } from 'node:fs/promises'
import { expect, test } from '@playwright/test'
import { illustrated } from './support/illustrated'
import { draw, picture, pictureServer } from './support/pictures'
import { callCreator } from './support/project'
import { localCrew, onStudio } from './support/studio'

test('单章目录：直接确认，保留原文、拆分和键盘操作', async () => {
	test.setTimeout(90000)
	await onStudio(test.info(), async (page, { projectDir }, shot) => {
		const server = await localCrew(page)
		try {
			const title = '提灯短篇'
			const sourcePath = test.info().outputPath('studio', `${title}.txt`)
			await writeFile(
				sourcePath,
				'第一章 旧校舍走廊\n\n爱丽丝提着灯，踏进旧校舍走廊。\n\n她在门边发现了一把钥匙。',
			)
			const book = await callCreator(page, 'import.file', {
				sourcePath,
				folder: projectDir,
				title,
				encoding: 'utf-8',
			})
			if (book.status !== 'ready') throw new Error('未生成待核对作品。')
			const { workId } = book
			const snapshot = () =>
				callCreator(page, 'workflow.outline.get', { workId })
			expect((await snapshot()).chapters).toHaveLength(1)
			await page.getByText('书库', { exact: true }).click()
			await page
				.getByTestId('library-book')
				.filter({ hasText: title })
				.getByRole('button', { name: '继续核对' })
				.click()
			const outline = page.getByTestId('outline')
			const button = (name: string) =>
				outline.getByRole('button', { name, exact: true })
			await button('继续核对').click()
			await expect(button('确认目录')).toBeEnabled({ timeout: 40000 })
			await callCreator(page, 'crew.stop', { workId })
			await shot('review-outline-single', undefined, async () => {
				await expect(button('确认目录')).toBeInViewport()
				await expect(button('查看原文')).toBeInViewport()
			})
			for (const name of ['与下章合并', '上移', '下移', '批量选择', '整理建议'])
				await expect(button(name)).toBeHidden()
			await expect(button('不参与改编')).toBeEnabled()
			await button('查看原文').press('Enter')
			await expect(outline).toContainText('发现了一把钥匙')
			await button('返回目录').press('Enter')
			await button('更多操作').press('Space')
			await expect(button('整理建议')).toBeVisible()
			await button('批量选择').press('Enter')
			await expect(button('全选本卷')).toBeEnabled()
			await button('取消批量').click()
			await button('更多操作').click()
			await button('拆分').click()
			await button('从这里拆分').first().click()
			await outline.getByLabel('新标题').fill('钥匙')
			await expect(button('保存')).toBeEnabled()
			await button('取消').click()
			await button('确认目录').press('Enter')
			await expect(page.getByTestId('studio')).toBeVisible()
			expect((await snapshot()).chapters).toHaveLength(1)
		} finally {
			await server.close()
		}
	})
})

test('同次返回两套候选，不把首图的监修结论套在另一张上', async () => {
	await onStudio(test.info(), async (page, { workId }, shot) => {
		const server = await pictureServer(page)
		server.portraitPair = true
		try {
			const button = (name: string) =>
				page.getByRole('button', { name, exact: true })
			const stage = async (kind: string, name: string) => {
				await expect
					.poll(
						async () =>
							(
								await callCreator(page, 'crew.items', {
									workId,
									status: 'open',
								})
							).items.map((i) => i.decisionRef?.decisionKind),
						{ timeout: 45000 },
					)
					.toContain(kind)
				await page
					.getByRole('navigation', { name: '制作流程' })
					.getByRole('button', { name, exact: true })
					.click()
			}
			await callCreator(page, 'workflow.update', {
				workId,
				scopeKind: 'work',
				steps: [
					{
						stepId: 'first_chapter_visual',
						role: 'painter',
						enabled: true,
						gate: 'manual',
						confirmCharacters: true,
					},
					{
						stepId: 'chapter_inspect',
						role: 'art_supervisor',
						enabled: true,
						gate: 'auto',
					},
				],
			})
			await button('开始制作').click()
			await stage('outline', '目录')
			await button('确认目录').click()
			await stage('accept_style', '画风')
			await button('确认画风').click()
			await stage('choose_outfit', '主要角色')
			const visual = page.getByTestId('visual')
			await expect(button('候选 2')).toBeVisible()
			await button('候选 1').click()
			await expect(visual.getByText('已通过', { exact: true })).toBeVisible()
			await button('候选 2').click()
			await expect(visual.getByText('待确认', { exact: true })).toBeVisible()
			await expect(visual.getByText('已通过', { exact: true })).toHaveCount(0)
			await shot('outfit-alternate')
			await callCreator(page, 'crew.stop', { workId })
			const parts = (
				await callCreator(page, 'canvas.get', {
					workId,
					kind: 'visual_finalize',
				})
			).requiredParts
			const choice = parts?.find((p) => p.kind === 'outfit')?.candidates[1]
			if (!choice) throw new Error('缺少同次返回的第二张候选')
			await button('采用造型').click()
			await expect
				.poll(async () => {
					const group = await callCreator(page, 'bibleAssets.candidateGroup', {
						workId,
						groupId: choice.groupId,
					})
					return group.targets
						.flatMap((t) => t.candidates)
						.find((c) => c.candidateId === choice.candidateId)?.state
				})
				.toBe('adopted')
		} finally {
			await server.close()
		}
	})
})

test('审阅与回看：目录、插图、画风、造型', async () => {
	test.setTimeout(420000)
	await onStudio(
		test.info(),
		async (page, { workId, secondWorkId }, shot) => {
			page.setDefaultTimeout(13000)
			page.on('console', (msg) => {
				if (msg.type() === 'error')
					console.log('error', msg.text().slice(0, 220))
			})
			const server = await pictureServer(page)
			try {
				const b = (name: string) =>
					page.getByRole('button', { name, exact: true })
				const stage = async (name: string) =>
					page
						.getByRole('navigation', { name: '制作流程' })
						.getByRole('button', { name, exact: true })
						.click({ timeout: 18000 })
				const items = async () =>
					(await callCreator(page, 'crew.items', { workId, status: 'open' }))
						.items
				const outline = () =>
					callCreator(page, 'workflow.outline.get', { workId })
				const gate = (kind: string) =>
					expect
						.poll(
							async () =>
								(await items()).map((x) => x.decisionRef?.decisionKind),
							{ timeout: 40000 },
						)
						.toContain(kind)
				const back = () => b('返回制作台').click()
				const chapters = (await outline()).chapters
				expect(chapters.length).toBeGreaterThan(2)
				await callCreator(page, 'workflow.update', {
					workId,
					scopeKind: 'work',
					steps: [
						{
							stepId: 'chapter_inspect',
							enabled: false,
							role: 'art_supervisor',
							gate: 'auto',
						},
					],
				})
				await b('开始制作').click()
				await gate('outline')
				await stage('目录')
				await expect(b('确认目录')).toBeEnabled()
				await shot('review-outline')
				await b('查看原文').click()
				await expect(page.getByTestId('outline')).toContainText(
					'发现了一把钥匙',
				)
				await b('返回目录').click()
				await b('批量选择').click()
				await b('全选本卷').click()
				await shot('outline-bulk')
				await b('不参与改编').click()
				await expect
					.poll(async () => (await outline()).draft?.participation?.length)
					.toBe(1)
				await b('取消批量').click()
				await b('放弃修改').click()
				await expect.poll(async () => (await outline()).draft).toBeNull()
				const discarded = async () => {
					await b('放弃修改').click()
					await expect.poll(async () => (await outline()).draft).toBeNull()
					await expect(b('放弃修改')).toHaveCount(0)
				}
				const checkStructure = async (kind: string) => {
					await expect
						.poll(async () => (await outline()).draft?.changes?.at(-1)?.kind)
						.toBe(kind)
				}
				await b('拆分').click()
				await page.getByLabel('新标题').fill('发现钥匙')
				await expect(b('保存')).toBeDisabled()
				await b('从这里拆分').nth(1).click()
				await b('保存').click()
				await checkStructure('split')
				await discarded()
				await b('与下章合并').click()
				await checkStructure('merge')
				await discarded()
				await b('删除章节').click()
				await checkStructure('exclude')
				await discarded()
				await b('卷设置').click()
				await b('整卷不参与改编').click()
				await expect
					.poll(async () => (await outline()).draft?.participation?.[0])
					.toMatchObject({
						volumeId: chapters[0].volumeId,
						participatesInAdaptation: false,
					})
				await discarded()
				await b('卷改名').click()
				await page.getByLabel('新标题').fill('港口记事')
				await b('保存').click()
				await expect
					.poll(async () => (await outline()).draft?.renames?.[0])
					.toMatchObject({ kind: 'volume', title: '港口记事' })
				await discarded()
				const directory = page.getByTestId('directory')
				await directory.getByText(chapters[2].title, { exact: true }).click()
				await b('从本章拆卷').click()
				await page.getByLabel('新标题').fill('港口记事')
				await b('保存').click()
				await checkStructure('splitVolume')
				await b('恢复原始划分').click()
				await checkStructure('restoreOriginal')
				await discarded()
				await b('卷设置').click()
				await directory.getByText(chapters[0].title, { exact: true }).click()
				await b('改名').click()
				await page.getByLabel('新标题').fill('雾中的旧校舍')
				await b('保存').click()
				await b('下移').click()
				await expect
					.poll(async () => (await outline()).draft?.moves?.length)
					.toBe(1)
				await back()
				await stage('目录')
				await expect(page.getByTestId('directory')).toContainText(
					'雾中的旧校舍',
				)
				await b('整理建议').click()
				const composer = page
					.getByTestId('session-compose')
					.getByRole('textbox')
				await composer.fill('确认')
				await composer.press('Enter')
				await expect
					.poll(async () => (await outline()).chapters[1].title)
					.toBe('雾中的旧校舍')
				await expect(page.getByTestId('outline')).toContainText('回看目录')
				await page.keyboard.press('Escape')
				await back()
				await gate('screen_illustrations')
				await stage('插图')
				await expect(page.getByTestId('source-image')).toHaveCount(6)
				await b('取消全选').click()
				await b('全选').click()
				await b('插图 2').click()
				await page.getByTestId('source-image').first().hover()
				await b('分类与说明').first().click()
				await page.getByLabel('分类', { exact: true }).fill('地点')
				await page.getByLabel('说明', { exact: true }).fill('灯塔与海湾')
				await b('完成').click()
				await page.mouse.move(0, 0)
				await shot('review-illustrations')
				await b('上传参考图').click()
				await page
					.getByTestId('reference-only')
					.locator('input')
					.setInputFiles({
						name: '参考.webp',
						mimeType: 'image/webp',
						buffer: await picture('awu-standing'),
					})
				await expect
					.poll(
						async () =>
							(
								await callCreator(page, 'bibleAssets.listReferences', {
									workId,
									assetId: 'main_visual',
								})
							).references.length,
					)
					.toBe(1)
				await expect(
					(
						await callCreator(page, 'bibleAssets.list', { workId })
					).assets.filter((a) => a.kind === 'style'),
				).toHaveLength(0)
				await back()
				await stage('插图')
				await expect(page.getByTestId('illustrations')).toContainText(
					'灯塔与海湾',
				)
				await expect(page.getByTestId('illustrations')).toContainText(
					'保留 5 张',
				)
				for (let i = 0; i < 4; i++)
					await draw(page, workId, 'main_visual', 'main-visual')
				await b('确认取舍').click()
				const images = await callCreator(page, 'canvas.get', {
					workId,
					kind: 'illustrations',
				})
				expect(images.illustrations?.[0]).toMatchObject({
					category: '地点',
					note: '灯塔与海湾',
					screenedBy: 'user',
				})
				expect(images.illustrations?.[1]).toMatchObject({ keep: false })
				await gate('choose_style')
				await stage('画风')
				await expect(b('确认画风')).toBeEnabled()
				await expect(
					page.getByRole('button', { name: /^候选 [1-4]$/ }),
				).toHaveCount(4)
				await b('编辑描述').click()
				await page
					.getByLabel('描述', { exact: true })
					.fill('低饱和的港口和偏冷的水彩夜色')
				await b('添加排除词').click()
				await page.getByLabel('排除词').fill('高饱和霓虹')
				await b('添加').click()
				await b('完成').click()
				await shot('review-visual', undefined, async () => {
					await expect(b('带意见重出候选')).toBeInViewport({ ratio: 1 })
				})
				await back()
				await stage('画风')
				await expect(page.getByTestId('visual')).toContainText('高饱和霓虹')
				await expect(page.getByTestId('visual')).toContainText(
					'低饱和的港口和偏冷的水彩夜色',
				)
				await callCreator(page, 'crew.stop', { workId })
				await b('确认画风').click()
				await expect(page.getByTestId('studio')).toBeVisible()
				await callCreator(page, 'bibleAssets.replaceUpload', {
					workId,
					assetId: 'alice/casual/neutral',
					kind: 'character',
					anchorId: 'alice',
					targetRevision: 0,
					dataBase64: (await picture('awu-standing')).toString('base64'),
				})
				for (let i = 0; i < 3; i++)
					await draw(page, workId, 'alice/casual/neutral', 'character')
				await b('继续制作').click()
				await gate('choose_outfit')
				await stage('主要角色')
				await expect(b('采用造型')).toBeEnabled()
				await shot('review-characters')
				await b('候选 2').click()
				await callCreator(page, 'crew.stop', { workId })
				const original = await callCreator(page, 'bibleAssets.get', {
					workId,
					assetId: 'alice/casual/neutral',
				})
				await b('采用造型').click()
				await expect
					.poll(
						async () =>
							(
								await callCreator(page, 'bibleAssets.get', {
									workId,
									assetId: 'alice/casual/neutral',
								})
							).asset?.revision,
					)
					.toBe((original.asset?.revision ?? 0) + 1)
				await expect(page.getByTestId('studio')).toBeVisible()
				await stage('主要角色')
				await expect(page.getByTestId('visual')).toContainText('回看主要角色')
				await shot('revisit-characters')
				await b('带意见重出候选').click()
				await page.getByLabel('修改意见').fill('保留深色风衣')
				await b('带意见重出候选').click()
				await expect(page.getByTestId('selected-pictures')).toContainText(
					'爱丽丝',
				)
				await expect(page.getByLabel('重画原因')).toHaveValue(/保留深色风衣/)

				await back()
				await stage('画风')
				await shot('revisit-visual')
				await b('存入画风库').click()
				await expect
					.poll(async () =>
						(await callCreator(page, 'styleLibrary.list', {})).styles.map(
							(s) => s.name,
						),
					)
					.toContain('雾港夜色')
				await back()
				await stage('画风')
				await page
					.getByTestId('visual')
					.getByRole('button', { name: '雾港夜色', exact: true })
					.click()
				await b('使用此参考').click()
				await expect
					.poll(
						async () =>
							// 还没存进去时命令报「尚未选择」，继续等。
							(
								await callCreator(page, 'styleLibrary.workReference', {
									workId,
								}).catch(() => undefined)
							)?.styleId,
					)
					.toBe((await callCreator(page, 'styleLibrary.list', {})).styles[0].id)
				await back()
				await stage('画风')
				await expect(page.getByTestId('visual')).toContainText(
					'参考：画风库 · 雾港夜色',
				)
				await expect(page.getByText('已设为制作参考')).toHaveCount(0)
				await shot('revisit-library')
				await back()
				await stage('导入')
				await shot('revisit-import')
				await back()
				await stage('目录')
				await b('不参与改编').click()
				await b('查看影响').click()
				await expect(page.getByTestId('impact')).toBeVisible()
				await shot('revisit-exclusion')
				await b('放弃修改').click()
				await b('改名').click()
				await page.getByLabel('新标题').fill('雨中的提灯')
				await b('保存').click()
				await b('查看影响').click()
				await shot('revisit-outline')
				await b('应用修改').click()
				await expect
					.poll(async () => (await outline()).chapters[0].title)
					.toBe('雨中的提灯')
				expect(
					(
						await callCreator(page, 'workflow.outline.get', {
							workId: secondWorkId,
						})
					).draft,
				).toBeNull()
				await expect(page.getByTestId('studio')).toBeVisible()
				await draw(page, workId, 'alice/casual/neutral', 'character')
				await stage('主要角色')
				await b('候选 1').click()
				await b('查看影响').click()
				await expect(page.getByTestId('impact')).toBeVisible()
				await expect(b('重画列出范围')).toBeVisible()
				await shot('revisit-look-impact')
				await b('只采用新依据，保留现有画面').click()
				await expect(page.getByTestId('studio')).toBeVisible()
				await expect
					.poll(
						async () =>
							(
								await callCreator(page, 'bibleAssets.get', {
									workId,
									assetId: 'alice/casual/neutral',
								})
							).asset?.revision,
					)
					.toBe((original.asset?.revision ?? 0) + 2)
				await page
					.getByTestId('studio')
					.getByText('第二卷 海港灯影', { exact: true })
					.first()
					.click()
				await expect(page.getByTestId('shell-current-work')).toContainText(
					'海港灯影',
				)
				await stage('目录')
				await b('继续核对').click()
				await expect(b('放弃核对')).toBeVisible()
				await b('改名').click()
				await page.getByLabel('新标题').fill('将被放弃的修改')
				await b('保存').click()
				await expect
					.poll(
						async () =>
							(
								await callCreator(page, 'workflow.outline.get', {
									workId: secondWorkId,
								})
							).draft?.renames?.[0].title,
					)
					.toBe('将被放弃的修改')
				await b('放弃核对').click()
				await b('确认').click()
				await expect(page.getByTestId('studio')).toBeVisible()
				const cancelled = await callCreator(page, 'workflow.outline.get', {
					workId: secondWorkId,
				})
				expect(cancelled.draft).toBeNull()
				expect(cancelled.chapters[0].title).not.toBe('将被放弃的修改')
			} finally {
				await server.close()
			}
		},
		illustrated,
	)
})

test('35b · 逐对象口头决定与同时待审的两套造型', async () => {
	test.setTimeout(240000)
	await onStudio(
		test.info(),
		async (page, { workId }) => {
			const server = await pictureServer(page)
			page.setDefaultTimeout(12000)
			page.on('console', (m) => {
				if (m.type() === 'error') console.log('error', m.text().slice(0, 240))
			})
			try {
				const b = (name: string) =>
					page.getByRole('button', { name, exact: true })
				const stage = (name: string) =>
					page
						.getByRole('navigation', { name: '制作流程' })
						.getByRole('button', { name, exact: true })
						.click()
				const pending = async () =>
					(await callCreator(page, 'crew.items', { workId, status: 'open' }))
						.items
				const gate = async (kind: string, count = 1) => {
					await expect
						.poll(
							async () =>
								(await pending()).filter(
									(i) => i.decisionRef?.decisionKind === kind,
								).length,
							{ timeout: 30000 },
						)
						.toBe(count)
					return (await pending()).filter(
						(i) => i.decisionRef?.decisionKind === kind,
					)
				}
				const oral = async (
					row: Awaited<ReturnType<typeof pending>>[number],
					text: string,
				) => {
					const { sessionId, decisionRef } = row
					if (!sessionId || !decisionRef) throw new Error('决定缺少会话归属。')
					const { entry, mode } = await callCreator(page, 'session.send', {
						workId,
						sessionId,
						decisionRef,
						text,
					})
					expect(entry.text).toBe(text)
					const status = async () =>
						(
							await callCreator(page, 'crew.item', {
								workId,
								itemId: row.itemId,
							})
						).status
					console.log(
						'session.send',
						decisionRef.decisionKind,
						mode,
						await status(),
					)
					return { entry, mode, status, sessionId }
				}
				const visual = page.getByTestId('visual')
				await callCreator(page, 'workflow.update', {
					workId,
					scopeKind: 'work',
					steps: [
						{
							stepId: 'chapter_inspect',
							enabled: false,
							role: 'art_supervisor',
							gate: 'auto',
						},
					],
				})
				await b('开始制作').click()
				await gate('outline')
				await stage('目录')
				await b('确认目录').click()
				const [images] = await gate('screen_illustrations')
				await stage('插图')
				await expect(b('确认取舍')).toBeEnabled()
				await b('插图 2').click()
				await expect(page.getByTestId('illustrations')).toContainText(
					'保留 5 张',
				)
				await expect(b('放弃修改')).toBeVisible()
				for (let i = 0; i < 2; i++)
					await draw(page, workId, 'main_visual', 'main-visual')
				const { mode, status } = await oral(images, '确认')
				expect(mode).toBe('started')
				await expect.poll(status, { timeout: 25000 }).toBe('resolved')
				await expect(page.getByTestId('illustrations')).toContainText(
					'回看插图',
				)
				const savedImages = (
					await callCreator(page, 'canvas.get', {
						workId,
						kind: 'illustrations',
					})
				).illustrations
				expect(savedImages?.[0]).toMatchObject({
					keep: true,
					screenedBy: 'user',
				})
				expect(savedImages?.[1]).toMatchObject({
					keep: false,
					screenedBy: 'user',
				})
				await b('返回制作台').click()
				const [style] = await gate('choose_style')
				const visualParts = async () =>
					(
						await callCreator(page, 'canvas.get', {
							workId,
							kind: 'visual_finalize',
						})
					).requiredParts ?? []
				await stage('画风')
				await expect(b('确认画风')).toBeEnabled()
				await callCreator(page, 'crew.stop', { workId })
				const styleTurn = await oral(style, '选第二张')
				// Style is accepted, but the stopped visual gate still owes outfits.
				expect(await styleTurn.status()).toBe('in_progress')
				const accepted = (await visualParts()).find(
					(p) => p.partId === style.partId,
				)
				expect(accepted).toMatchObject({ kind: 'style', status: 'accepted' })
				const second = accepted?.candidates[1]
				if (!second) throw new Error('缺少第二张画风候选。')
				const group = await callCreator(page, 'bibleAssets.candidateGroup', {
					workId,
					groupId: second.groupId,
				})
				const target = group.targets.find((t) => t.assetId === second.assetId)
				expect(target?.candidates).toContainEqual(
					expect.objectContaining({
						candidateId: second.candidateId,
						state: 'adopted',
					}),
				)
				await expect(visual).toContainText('回看画风')
				await b('返回制作台').click()
				const ids = ['alice/casual/neutral', 'alice/rain/neutral']
				const expected = new Map<string, string>()
				for (const assetId of ids) {
					await callCreator(page, 'bibleAssets.replaceUpload', {
						workId,
						assetId,
						kind: 'character',
						anchorId: 'alice',
						targetRevision: 0,
						dataBase64: (await picture('awu-standing')).toString('base64'),
					})
					expected.set(assetId, await draw(page, workId, assetId, 'character'))
				}
				await b('继续制作').click()
				const [firstOutfit] = await gate('choose_outfit')
				expect(firstOutfit.itemId).toBe(style.itemId)
				await stage('主要角色')
				await expect(b('采用造型')).toBeEnabled()
				await callCreator(page, 'crew.stop', { workId })
				const parts = async () =>
					(await visualParts()).filter((p) => p.kind === 'outfit')
				const start = await parts()
				const outfits = visual.getByRole('button', { name: /^爱丽丝/ })
				await expect(outfits).toHaveCount(2)
				for (const index of [1, 0]) {
					await outfits.nth(index).click()
					await expect(outfits.nth(index)).toHaveAttribute(
						'aria-pressed',
						'true',
					)
					await expect(b('候选 1')).toBeVisible()
					await expect(b('候选 2')).toHaveCount(0)
					await expect(b('采用造型')).toBeEnabled()
				}
				expect(start.map((x) => x.outfitId).sort()).toEqual(['casual', 'rain'])
				for (const p of start) {
					expect(p.status).toBe('ready')
					expect(p.candidates.map((c) => c.candidateId)).toEqual([
						expected.get(p.target.id),
					])
				}
				expect(start.map((p) => p.target.id).sort()).toEqual(ids)
				const first = await oral(firstOutfit, '选第一张')
				// A workflow gate exposes only one actionable item. The first
				// approval advances it to the remaining part without closing the gate.
				await expect.poll(first.status).toBe('open')
				const [remaining] = await gate('choose_outfit')
				expect(remaining.itemId).toBe(firstOutfit.itemId)
				expect(remaining.partId).not.toBe(firstOutfit.partId)
				expect(remaining.decisionRef?.target.id).not.toBe(
					firstOutfit.decisionRef?.target.id,
				)

				await expect(visual).toContainText('主要角色审阅')
				expect(
					(await parts())
						.filter((p) => p.status === 'ready')
						.map((p) => p.target.id),
				).toEqual([remaining.decisionRef?.target.id])
				const last = await oral(remaining, '选第一张')
				await expect.poll(last.status).toBe('resolved')
				await expect(visual).toContainText('回看主要角色')
				expect((await parts()).map((part) => part.status)).toEqual([
					'accepted',
					'accepted',
				])
			} finally {
				await server.close()
			}
		},
		illustrated,
		'海雾中的造型',
	)
})

test('35b · 从书库直达未核对作品，提交删卷、批量删除、移界与合卷', async () => {
	test.setTimeout(180000)
	await onStudio(
		test.info(),
		async (page, { projectDir }) => {
			const server = await pictureServer(page)
			page.setDefaultTimeout(15000)
			page.on('console', (m) => {
				if (m.type() === 'error') console.log('error', m.text().slice(0, 240))
			})
			try {
				const b = (name: string) =>
					page.getByRole('button', { name, exact: true })
				const title = '雾港目录校订'
				const original = await callCreator(page, 'import.file', {
					sourcePath: await illustrated(test.info().outputPath('studio')),
					folder: projectDir,
					title,
					encoding: 'utf-8',
				})
				if (original.status !== 'ready') throw new Error('未生成待核对作品。')
				const { workId } = original
				expect(
					(await callCreator(page, 'library.list', {})).works.find(
						(w) => w.workId === workId,
					)?.reviewPending,
				).toBe(true)
				await page.getByText('书库', { exact: true }).click()
				const card = page.getByTestId('library-book').filter({ hasText: title })
				await expect(card).toContainText('等待核对原文')
				await card.getByRole('button', { name: '继续核对' }).click()
				await expect(page.getByTestId('outline')).toContainText(title)
				await expect(page.getByTestId('shell-current-work')).toContainText(
					title,
				)
				const snapshot = () =>
					callCreator(page, 'workflow.outline.get', { workId })
				const before = await snapshot()
				const ids = before.chapters.map((c) => c.chapterId)
				expect(ids).toHaveLength(6)
				await b('继续核对').click()
				await expect(b('确认目录')).toBeEnabled()
				await callCreator(page, 'crew.stop', { workId })
				const directory = page.getByTestId('directory')
				async function select(i: number) {
					await directory
						.getByText(before.chapters[i].title, { exact: true })
						.click()
				}
				const split = async (label: string) => {
					await b('从本章拆卷').click()
					await page.getByLabel('新标题').fill(label)
					await b('保存').click()
					await expect(directory).toContainText(label)
				}
				await select(5)
				await b('卷设置').click()
				await split('附录卷')
				await b('删除本卷').click()
				await expect
					.poll(async () =>
						(await snapshot()).draft?.changes?.map((c) => c.kind),
					)
					.toEqual(['splitVolume', 'excludeVolume'])
				await b('卷设置').click()
				await b('批量选择').click()
				for (const i of [3, 4])
					await directory
						.locator('[data-chapter-id]')
						.nth(i)
						.getByRole('checkbox')
						.check()
				await b('删除章节').click()
				await expect
					.poll(async () => (await snapshot()).draft?.changes?.at(-1))
					.toMatchObject({ kind: 'exclude', chapterIds: ids.slice(3, 5) })
				await b('确认目录').click()
				await expect(page.getByTestId('studio')).toBeVisible()
				const trimmed = await snapshot()
				expect(trimmed.chapters.map((c) => c.chapterId)).toEqual(
					ids.slice(0, 3),
				)
				expect(trimmed.volumes.map((v) => v.title)).not.toContain('附录卷')
				expect(trimmed.original).toEqual(before.original)
				expect(trimmed.draft).toBeNull()
				async function panel(i: number) {
					await page
						.getByRole('navigation', { name: '制作流程' })
						.getByRole('button', { name: '目录', exact: true })
						.click()
					// A structural change can invalidate the original gate. Re-enter
					// the real review instead of treating an unconfirmed gate as completed.
					await expect(b('卷设置')).toBeVisible()
					if (await b('继续核对').isVisible()) {
						await b('继续核对').click()
						await expect(b('确认目录')).toBeEnabled()
						await callCreator(page, 'crew.stop', { workId })
						await b('确认目录').click()
						await expect(page.getByTestId('studio')).toBeVisible()
						await page
							.getByRole('navigation', { name: '制作流程' })
							.getByRole('button', { name: '目录', exact: true })
							.click()
					}
					await expect(page.getByTestId('outline')).toContainText('回看目录')
					await select(i)
					await b('卷设置').click()
				}
				async function commit() {
					await b('查看影响').click()
					await expect(page.getByTestId('impact')).toBeVisible()
					await b('应用修改').click()
					await expect(page.getByTestId('studio')).toBeVisible()
					return snapshot()
				}
				await panel(1)
				await split('次卷')
				const divided = await commit()
				const left = trimmed.chapters[0].volumeId
				const right = divided.volumes.find((v) => v.title === '次卷')?.volumeId
				expect(right).toBeTruthy()
				expect(divided.chapters.map((c) => c.volumeId)).toEqual([
					left,
					right,
					right,
				])
				await panel(2)
				await b('将卷界移到本章').click()
				const moved = await commit()
				expect(moved.chapters.map((c) => c.volumeId)).toEqual([
					left,
					left,
					right,
				])
				await panel(0)
				await b('与下卷合并').click()
				const merged = await commit()
				expect(merged.chapters.map((c) => c.volumeId)).toEqual([
					left,
					left,
					left,
				])
				expect(merged.volumes.map((v) => v.volumeId)).not.toContain(right)
				expect(merged.chapters.map((c) => c.chapterId)).toEqual(ids.slice(0, 3))
				expect(merged.original).toEqual(before.original)
			} finally {
				await server.close()
			}
		},
		undefined,
		'分卷检查底本',
	)
})
