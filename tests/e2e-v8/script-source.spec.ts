import { expect, test } from '@playwright/test'
import { callCreator, publishV8Chapter } from './support/project'
import { holdTurn } from './support/source-turn'
import { localCrew, onStudio } from './support/studio'

test('整句旁白形式：预览、改字、纸笺大字分页和署名', async () => {
	await onStudio(test.info(), async (page, { workId }) => {
		await publishV8Chapter(page, workId)
		const button = (name: string) =>
			page.getByRole('button', { name, exact: true })
		const tab = (name: string) => page.getByRole('tab', { name, exact: true })
		const script = page.getByTestId('script')
		const line = (n: number) =>
			script.getByRole('textbox', { name: `第 ${n} 行`, exact: true })
		const details = async (n: number) => {
			await script
				.getByTestId('script-line')
				.nth(n - 1)
				.hover()
			await button(`编辑第 ${n} 行细节`).click()
		}
		await button('剧本').click()
		await details(1)
		await tab('书信').click()
		await button('收起细节').click()
		await line(1).clear()
		await expect(script.getByText('已暂存', { exact: true })).toBeVisible()
		await button('设定集').click()
		await button('剧本').click()
		await details(1)
		await expect(tab('书信')).toHaveAttribute('aria-selected', 'true')
		await button('收起细节').click()
		const letter = '灯下见。手紙を読んでください。請等我。See you tonight. '
			.repeat(4)
			.trim()
		await line(1).fill(letter)
		await details(2)
		await tab('旁白').click()
		await tab('署名').click()
		await button('收起细节').click()
		await line(2).fill('小林。')
		await line(1).click()
		await button('预览编辑').click()
		const draft = page.getByTestId('draft-stage')
		await expect(
			draft.locator('[data-form="letter"] .nl-text-display'),
		).toHaveText(letter)
		await button('全屏试玩').click()
		const stage = page.locator('.nl-player .nl-player-stage')
		const viewport = stage.locator('.nl-player-text')
		await expect(stage.locator('[data-form="letter"]')).toBeVisible()
		await button('设置').click()
		await page.getByRole('slider', { name: '字号' }).press('End')
		await page.getByRole('slider', { name: '文字速度' }).press('End')
		await tab('浅色纸笺').click()
		await button('返回游戏').click()
		await expect(viewport).toHaveCSS('font-size', '48px')
		const pages = Number(await viewport.getAttribute('data-pages'))
		expect(pages).toBeGreaterThan(1)
		for (let pageNumber = 1; pageNumber <= pages; pageNumber++) {
			await expect(viewport).toHaveAttribute('data-page', String(pageNumber))
			await expect(viewport).toBeInViewport({ ratio: 1 })
			if (pageNumber < pages) await page.keyboard.press('PageDown')
		}
		await expect(viewport).toHaveAttribute('data-text-finished', 'true')
		await page.keyboard.press('PageDown')
		await expect(
			stage.locator('[data-form="signature"] .nl-text-display'),
		).toHaveText('小林。')
		await expect(viewport).toHaveCSS('text-align', 'end')
		await expect(stage.locator('.nl-player-name')).toHaveCount(0)
	})
})

test('S14 / R618–619：原文分界、舞台、讨论、待选改写', async () => {
	test.setTimeout(240000)
	await onStudio(test.info(), async (page, { workId }, shot) => {
		await publishV8Chapter(page, workId)
		page.setDefaultTimeout(16000)
		const server = await localCrew(page)
		const gate = await holdTurn(page, server.baseUrl)
		try {
			const button = (name: string) =>
				page.getByRole('button', { name, exact: true })
			const ui = page.getByTestId('script')
			const at = { workId, chapterId: 'ch0001' }
			const board = async () =>
				(await callCreator(page, 'editor.snapshot', at)).chapter
			const original = await board()
			const pending = async () =>
				(await callCreator(page, 'editor.pendingResults', at)).results.filter(
					(r) => r.kind === 'rewrite',
				)
			const line = (n: number) =>
				ui.getByRole('textbox', { name: '第 ' + n + ' 行', exact: true })
			await button('剧本').click()
			await expect(line(2)).toHaveValue(/终于/)
			await page.locator('[data-testid=source-link]:visible').first().click()
			await expect(page.getByTestId('reader').locator('mark')).toHaveCount(2)
			await page.keyboard.press('Escape')
			await expect(line(2)).toHaveValue(/终于/)
			await button('讨论这一场').click()
			const panel = page.getByTestId('shell-session')
			await expect(panel.getByTestId('session-compose')).toContainText(
				'雨夜走廊',
			)
			await page.keyboard.press('Escape')
			await line(2).click()
			await line(2).press('Control+a')
			await expect(page.getByTestId('script-selection')).toContainText(
				'问制作组',
			)
			await button('引用到对话').click()
			await expect(panel.getByTestId('session-compose')).toContainText(
				'你终于来了',
			)
			await shot('script-discuss', panel)
			await page.keyboard.press('Escape')
			await button('原文对照').click()
			const compare = page.getByTestId('source-split')
			await expect(compare).toContainText('钥匙')
			await shot('script-source')
			await button('从这里分场').click()
			await compare.getByRole('textbox').fill('提灯者')
			await compare.getByRole('button', { name: '新增场次' }).click()
			await expect(page.getByTestId('scene')).toHaveCount(2)
			await expect(compare).toContainText('改编自第 1 段')
			await button('合并下一场').click()
			await expect(compare).toContainText('第 1 至 2 段')
			await button('关闭对照').click()
			await line(2).fill('去看看灯吧。')
			await button('预览编辑').click()
			const stage = page.getByTestId('draft-stage')
			await expect(stage.locator('canvas')).toBeVisible()
			await expect(stage).toContainText('去看看灯吧。')
			await shot('script-preview', stage)
			// 边看边改：下面改一个字，上面的画面跟着换。
			await line(2).fill('去看看灯吧，快点。')
			await expect(stage).toContainText('去看看灯吧，快点。')
			const key = {
				workId,
				ownerId: at.chapterId,
				kind: 'script' as const,
				baseRevision: (await callCreator(page, 'crew.chapters', { workId }))
					.rows[0].revision,
			}
			const draft = async () =>
				(await callCreator(page, 'crew.draft.get', key)).draft?.content
			await expect(ui.getByText('已暂存', { exact: true })).toBeVisible()
			const saved = await draft()
			expect(saved).toBeDefined()
			const instruction = ui.getByRole('textbox', { name: '给导演的要求' })
			const prompt = '视线移向走廊尽头的灯。\n停一下，再回头看向门口。'
			await instruction.fill(prompt)
			await instruction.press('ControlOrMeta+End')
			await instruction.pressSequentially('x')
			await instruction.press('ControlOrMeta+z')
			await expect(instruction).toHaveValue(prompt)
			await expect(line(2)).toHaveValue('去看看灯吧，快点。')
			await instruction.press('ControlOrMeta+Shift+z')
			await expect(instruction).toHaveValue(prompt + 'x')
			await instruction.press('ControlOrMeta+z')
			await shot('script-preview-undo', instruction, async () => {
				await expect(instruction).toHaveValue(prompt)
				await expect(line(2)).toBeInViewport()
				await expect(stage).toContainText('去看看灯吧，快点。')
			})
			await line(2).dispatchEvent('keydown', {
				key: 'z',
				ctrlKey: true,
				isComposing: true,
			})
			await line(2).press('ControlOrMeta+Shift+z')
			await expect(line(2)).toHaveValue('去看看灯吧，快点。')
			expect(await draft()).toEqual(saved)
			await line(2).press('ControlOrMeta+z')
			await expect(line(2)).toHaveValue('去看看灯吧。')
			await expect(stage).toContainText('去看看灯吧。')
			await line(1).click()
			await expect(stage).toContainText('夜色沉沉')
			await button('退出预览').click()
			await expect(stage).toHaveCount(0)
			expect((await board()).revision).toEqual(original.revision)
			while (await button('撤销').isEnabled()) await button('撤销').click()
			await expect(button('应用修改')).toBeDisabled()
			await expect.poll(draft).toBeUndefined()
			async function rewrite() {
				await button('改写本场').click()
				await page
					.getByTestId('rewrite')
					.getByRole('textbox')
					.fill('把雨声留在对白之前。')
				await button('交给编剧').click()
				await expect.poll(async () => (await pending()).length).toBe(1)
			}
			await button('改写本场').click()
			await page.getByTestId('rewrite').getByRole('textbox').fill('保留灯影。')
			await button('交给编剧').click()
			await gate.wait()
			await button('停止生成').click()
			await expect(button('交给编剧')).toBeVisible()
			gate.release()
			expect(await pending()).toHaveLength(0)
			expect((await board()).revision).toEqual(original.revision)
			await page.keyboard.press('Escape')
			await rewrite()
			await button('稍后处理').click()
			await ui.getByRole('button', { name: /待选结果/ }).click()
			await button('把雨声留在对白之前。').click()
			await button('放弃结果').click()
			await expect.poll(async () => (await pending()).length).toBe(0)
			await expect(page.getByTestId('rewrite')).toHaveCount(0)
			await line(1).fill('灯在走廊那头。')
			await button('应用修改').click()
			await button('确认应用').click()
			await expect(line(1)).toHaveValue('灯在走廊那头。')
			const baseline = await board()
			await rewrite()
			const proposal = page.getByTestId('rewrite')
			await expect(proposal.getByRole('checkbox')).toHaveCount(2)
			await expect(proposal).toContainText('灯在走廊那头。')
			await proposal.getByRole('checkbox', { name: '差异 1' }).check()
			await expect(
				proposal.getByRole('checkbox', { name: '差异 2' }),
			).not.toBeChecked()
			await shot('script-rewrite')
			await button('采用所选差异').click()
			await expect(page.getByTestId('script-impact')).toBeVisible()
			await button('确认应用').click()
			await expect.poll(async () => (await pending()).length).toBe(0)
			const applied = await board()
			expect(applied.revision).not.toEqual(baseline.revision)
			expect(applied.scenes[0].nvs).toContain('细雨敲打')
			expect(applied.scenes[0].nvs).toContain('@bg')
			expect(applied.scenes[0].nvs).toContain('@show')
			const target = { workId, assetId: 'corridor/day' }
			const args = {
				workId,
				actionKind: 'batch_redraw' as const,
				targets: [target.assetId],
				reason: '灯影',
				count: 2,
			}
			const { previewRef } = await callCreator(
				page,
				'crew.rework.preview',
				args,
			)
			gate.returnTwoImages()
			const { batchId } = await callCreator(page, 'crew.rework.propose', {
				...args,
				previewRef,
				start: true,
			})
			if (!batchId) throw new Error('没有生成画面批次')
			await expect
				.poll(
					async () =>
						(await callCreator(page, 'crew.rework.get', { workId, batchId }))
							.targets[0].status,
				)
				.toBe('success')
			const { targets } = await callCreator(page, 'crew.rework.get', {
				workId,
				batchId,
			})
			const groupId = targets[0].groupId
			if (!groupId) throw new Error('没有生成待选组')
			const group = async () =>
				(
					await callCreator(page, 'bibleAssets.candidateGroup', {
						workId,
						groupId,
					})
				).targets[0]
			expect((await group()).decision).toBe('pending')
			expect((await group()).candidates).toHaveLength(2)
			await ui.getByRole('button', { name: /待选结果/ }).click()
			const groups = page.getByTestId('pending-images')
			await expect(groups).toHaveCount(2)
			await expect(
				groups.filter({ hasText: '爱丽丝' }).locator('img'),
			).toHaveCount(1)
			const candidates = groups.filter({ hasText: '背景' })
			await expect(candidates.locator('img')).toHaveCount(2)
			await expect
				.poll(() =>
					candidates
						.locator('img')
						.evaluateAll((images) =>
							images.every(
								(i) => i instanceof HTMLImageElement && i.naturalWidth > 0,
							),
						),
				)
				.toBe(true)
			await candidates.getByRole('button', { name: /画面 1/ }).click()
			await expect(page.getByTestId('propose-mark')).toHaveCount(0)
			await expect(page.getByText('新建标记提案')).toHaveCount(0)
			await shot('script-images')
			await button('采用所选').click()
			await expect(candidates).toHaveCount(0)
			expect((await group()).decision).toBe('adopted')
			await ui.getByRole('button', { name: /待选结果/ }).click()
			await expect(groups).toHaveCount(1)
			await expect(groups).toContainText('爱丽丝')
			await groups.getByRole('button', { name: '放弃这组画面' }).click()
			await expect(groups).toHaveCount(0)
			await ui.getByRole('button', { name: /待选结果/ }).click()
			await expect(
				page.getByText('暂无待选结果。从场次标题旁开始改写。'),
			).toBeVisible()
			expect(
				(await callCreator(page, 'editor.pendingResults', at)).results,
			).toHaveLength(0)
			await page.keyboard.press('Escape')

			// R619 卷内图：经旧 editor.imageRevision / regenerateImage 产生背景与角色候选，并在待选结果采用与丢弃
			const bgRev = await callCreator(page, 'editor.imageRevision', {
				workId,
				assetId: 'corridor/day',
			})
			gate.returnTwoImages()
			const bgRegen = await callCreator(page, 'editor.regenerateImage', {
				workId,
				assetId: 'corridor/day',
				expectedRevision: bgRev.revision,
				instruction: '夜雨灯影',
				count: 1,
			})
			expect(bgRegen.status).toBe('candidates')
			const charRev = await callCreator(page, 'editor.imageRevision', {
				workId,
				assetId: 'alice/casual/neutral',
			})
			const charRegen = await callCreator(page, 'editor.regenerateImage', {
				workId,
				assetId: 'alice/casual/neutral',
				expectedRevision: charRev.revision,
				instruction: '柔光立绘',
				count: 2,
			})
			expect(charRegen.status).toBe('candidates')
			await ui.getByRole('button', { name: /待选结果/ }).click()
			await expect(groups).toHaveCount(2)
			const editorBg = groups.filter({ hasText: '夜雨灯影' })
			const editorChar = groups.filter({ hasText: '柔光立绘' })
			await expect(editorBg.locator('img')).toHaveCount(2)
			await expect(editorChar.locator('img')).toHaveCount(2)
			await expect
				.poll(() =>
					editorBg
						.locator('img')
						.evaluateAll((images) =>
							images.every(
								(i) => i instanceof HTMLImageElement && i.naturalWidth > 0,
							),
						),
				)
				.toBe(true)
			await editorBg.getByRole('button', { name: /画面 2/ }).click()
			await button('采用所选').click()
			await expect(editorBg).toHaveCount(0)
			expect(
				(
					await callCreator(page, 'editor.imageRevision', {
						workId,
						assetId: 'corridor/day',
					})
				).revision,
			).not.toBe(bgRev.revision)
			await ui.getByRole('button', { name: /待选结果/ }).click()
			await expect(groups).toHaveCount(1)
			await expect(editorChar).toBeVisible()
			await editorChar.getByRole('button', { name: '放弃这组画面' }).click()
			await expect(groups).toHaveCount(0)
			expect(
				(await callCreator(page, 'editor.pendingResults', at)).results,
			).toHaveLength(0)

			// R619 标记提案：从文字标记提交，不丢失正在编辑的台词和撤销记录。
			const markForm = page.getByTestId('propose-mark')
			async function openMarkForm() {
				await button('编辑第 2 行细节').press('Enter')
				await button('新建标记提案').press('Space')
				await page.keyboard.press('Tab')
				await expect(markForm.getByLabel('标记名')).toBeFocused()
			}
			const beforeMark = await line(2).inputValue()
			await line(2).fill('灯还亮着。')
			await openMarkForm()
			await markForm.getByLabel('标记名', { exact: true }).fill('glow')
			const markName = markForm.getByLabel('标记名', { exact: true })
			await markName.press('End')
			await markName.pressSequentially('x')
			await markName.press('ControlOrMeta+z')
			await expect(markName).toHaveValue('glow')
			await expect(line(2)).toHaveValue('灯还亮着。')
			await markForm
				.getByLabel('标记样式', { exact: true })
				.fill('color: #ffa;')
			await markForm.getByLabel('逐字生效', { exact: true }).check()
			await shot('script-mark-proposal', markForm)
			await markForm
				.getByRole('button', { name: '提交标记提案', exact: true })
				.click()
			await expect(
				ui.getByRole('button', { name: '待选结果 · 1', exact: true }),
			).toBeVisible()
			await expect(line(2)).toHaveValue('灯还亮着。')
			await expect(button('新建标记提案')).toHaveCount(0)
			await button('撤销').click()
			await expect(line(2)).toHaveValue(beforeMark)
			await line(2).fill('别熄灯。')
			await ui.getByRole('button', { name: /待选结果/ }).click()
			const suggestion = page.getByTestId('mark-suggestion')
			await expect(suggestion).toContainText('标记提案 · glow')
			await expect(suggestion).toContainText('逐字生效')
			await suggestion
				.getByRole('button', { name: '采用', exact: true })
				.click()
			await expect
				.poll(
					async () =>
						(await callCreator(page, 'editor.snapshot', at)).settings
							.customMarks.glow,
				)
				.toEqual({ css: 'color: #ffa;', perChar: true })
			expect((await board()).markSuggestions).toEqual([])
			await expect(line(2)).toHaveValue('别熄灯。')
			await button('撤销').click()
			await expect(line(2)).toHaveValue(beforeMark)
			await openMarkForm()
			await expect(button('glow')).toBeVisible()
			await markForm.getByLabel('标记名', { exact: true }).fill('fade')
			await markForm
				.getByLabel('标记样式', { exact: true })
				.fill('opacity: 0.7;')
			await markForm
				.getByRole('button', { name: '提交标记提案', exact: true })
				.click()
			await expect(
				ui.getByRole('button', { name: '待选结果 · 1', exact: true }),
			).toBeVisible()
			await ui.getByRole('button', { name: /待选结果/ }).click()
			await expect(suggestion).toContainText('标记提案 · fade')
			await suggestion
				.getByRole('button', { name: '拒绝', exact: true })
				.click()
			await expect
				.poll(async () => (await board()).markSuggestions.length)
				.toBe(0)
			const marksAfter = (await callCreator(page, 'editor.snapshot', at))
				.settings.customMarks
			expect(marksAfter).toEqual({
				glow: { css: 'color: #ffa;', perChar: true },
			})
		} finally {
			await gate.close()
			await server.close()
		}
	})
})

test('第 13 项：跨原段拖动相邻两场的终点和起点，重读暂存及正式稿', async () => {
	await onStudio(
		test.info(),
		async (page, { workId }) => {
			const at = { workId, chapterId: 'ch0001' }
			const board = async () =>
				(await callCreator(page, 'editor.snapshot', at)).chapter
			const revision = async () =>
				(await callCreator(page, 'crew.chapters', { workId })).rows[0].revision
			async function apply(draftId: string) {
				const id = { workId, draftId }
				const { impactRef } = await callCreator(
					page,
					'editor.previewImpact',
					id,
				)
				await callCreator(page, 'editor.applyDraft', { ...id, impactRef })
			}
			// W4 imports only two paragraphs per chapter. Merge through the public
			// outline contract to obtain four real paragraph IDs and their anchors.
			const { baseRevisions } = await callCreator(
				page,
				'workflow.outline.get',
				{
					workId,
				},
			)
			const outline = await callCreator(page, 'crew.draft.put', {
				workId,
				kind: 'review',
				ownerId: 'outline',
				baseRevision: baseRevisions[0].outlineRevision,
				content: {
					outline: {
						baseRevisions,
						changes: [{ ...at, kind: 'merge', nextChapterId: 'ch0002' }],
					},
				},
			})
			await apply(outline.draft.draftId)
			const { paragraphs } = await board()
			expect(paragraphs).toHaveLength(4)
			const ids = paragraphs.map((row) => row.id)
			const key = {
				workId,
				ownerId: at.chapterId,
				kind: 'script' as const,
				baseRevision: await revision(),
			}
			const scenes = ['门前', '屋内'].map((title, i) => {
				const sourceIds = ids.slice(2 * i, 2 * i + 2)
				return {
					sceneId: i ? 'b7ab0002' : 'b7ab0001',
					sourceIds,
					nvs: [
						`scene ${title}`,
						`source ${sourceIds.join('-')}`,
						'',
						`: ${paragraphs[2 * i].text}${i ? ' #0002' : ' #0001'}`,
						'',
					].join('\n'),
				}
			})
			const seed = await callCreator(page, 'crew.draft.put', {
				...key,
				content: { scenes },
			})
			await apply(seed.draft.draftId)
			key.baseRevision = await revision()
			const original = await board()
			const ranges = (cut: number) => [ids.slice(0, cut), ids.slice(cut)]
			expect(original.scenes.map((s) => s.sourceIds)).toEqual(ranges(2))
			const draft = async () =>
				(await callCreator(page, 'crew.draft.get', key)).draft?.content.scenes
			const button = (name: string) =>
				page.getByRole('button', { name, exact: true })
			async function commitBoundary(previous: number, next: number) {
				// No paragraph may disappear, be duplicated or move to another
				// chapter. Only the shared boundary may move, never a scene ID.
				await expect
					.poll(async () => (await draft())?.map((s) => s.sourceIds))
					.toEqual(ranges(next))
				expect((await board()).scenes.map((s) => s.sourceIds)).toEqual(
					ranges(previous),
				)
				expect(await revision()).toBe(key.baseRevision)
				await button('应用修改').click()
				await button('确认应用').click()
				await expect(button('应用修改')).toBeDisabled()
				const current = await revision()
				expect(current).toBe(key.baseRevision + 1)
				key.baseRevision = current
				const applied = await board()
				expect(applied.paragraphs).toEqual(original.paragraphs)
				expect(applied.scenes.map((s) => s.sceneId)).toEqual(
					scenes.map((s) => s.sceneId),
				)
				expect(applied.scenes.map((s) => s.sourceIds)).toEqual(ranges(next))
				for (const [index, span] of ranges(next).entries()) {
					expect(applied.scenes[index].nvs).toContain(
						`source ${span[0]}-${span.at(-1)}`,
					)
				}
				await button('原文对照').click()
			}
			await button('剧本').click()
			await button('原文对照').click()
			const compare = page.getByTestId('source-split')
			await expect(compare).toContainText('第 1 至 2 段')
			const paragraph = (index: number) =>
				compare
					.getByRole('listitem')
					.filter({ hasText: paragraphs[index].text })
			await button('拖动终点').dragTo(paragraph(1), {
				targetPosition: { x: 45, y: 4 },
			})
			await expect(compare).toContainText('改编自第 1 段')
			await commitBoundary(2, 1)
			await button('第 2 场 · 屋内').click()
			await expect(compare).toContainText('第 2 至 4 段')
			const target = await paragraph(2).boundingBox()
			if (!target) throw new Error('第三段未显示')
			await button('拖动起点').dragTo(paragraph(2), {
				targetPosition: { x: 45, y: target.height - 4 },
			})
			await expect(compare).toContainText('改编自第 4 段')
			await commitBoundary(1, 3)
			await expect(compare).toContainText('第 1 至 3 段')
			await compare.getByTestId('source-link').click()
			const marks = page.getByTestId('reader').locator('mark')
			await expect(marks).toHaveText(paragraphs.slice(0, 3).map((p) => p.text))
			await page.keyboard.press('Escape')
			await button('第 2 场 · 屋内').click()
			await expect(compare).toContainText('改编自第 4 段')
			await compare.getByTestId('source-link').click()
			await expect(marks).toHaveText([paragraphs[3].text])
		},
		'雾港分场',
	)
})
