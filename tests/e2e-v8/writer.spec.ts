import { readFile } from 'node:fs/promises'
import { expect, test } from '@playwright/test'
import { callCreator } from './support/project'
import { localCrew, onStudio } from './support/studio'

test('C32–37 / R607 · 编剧预设、备料、排序与真实试写', async () => {
	test.setTimeout(360000)
	await onStudio(
		test.info(),
		async (page, { workId }, shot, _resize, download) => {
			page.setDefaultTimeout(12000)
			const server = await localCrew(page)
			try {
				await page.getByRole('link', { name: '设置', exact: true }).click()
				await page.getByTestId('nav-writer').click()
				const writer = page.getByTestId('writer')
				const button = (name: string) =>
					writer.getByRole('button', { name, exact: true })
				const tab = (name: string) =>
					writer.getByRole('tab', { name, exact: true })
				const input = (name: string) =>
					writer.getByRole('textbox', { name, exact: true })
				const presets = () =>
					callCreator(page, 'writer.presets.list', { workId })
				const save = () =>
					page
						.getByTestId('settings')
						.getByRole('button', { name: '保存', exact: true })
						.click()
				const dialog = page.getByRole('dialog')
				await expect(
					page.getByTestId('settings-content').getByTestId('writer'),
				).toBeVisible()
				await expect(page).toHaveURL(/#\/settings$/)
				await button('新建').click()
				await expect(
					writer.getByRole('spinbutton', { name: '温度' }),
				).toHaveCount(0)
				await expect(input('试写原文')).toHaveCount(0)
				await expect(writer.getByRole('combobox')).toHaveCount(0)
				await button('插入资料').click()
				await dialog.getByRole('button', { name: /设定集/ }).click()
				const last = writer
					.getByTestId('prompt-blocks')
					.getByRole('listitem')
					.last()
				await expect(last).toContainText(
					'截至本章已揭示的角色、地点、术语等设定',
				)
				await expect(last.getByRole('textbox')).toHaveCount(0)
				await last.getByRole('button', { name: '删除提示块' }).click()
				await input('预设名称').fill('短句与留白')
				await input('提示内容').fill('只交付剧本。')
				await input('文风说明').fill('只用动作和短句推进情节。')
				await input('输出约束').fill('禁止解释人物动机。')
				await page.getByTestId('nav-workflow').click()
				await expect(writer).toHaveCount(0)
				await expect(
					page
						.getByTestId('settings-content')
						.getByRole('heading', { name: '准备与首章' }),
				).toBeVisible()
				await page.getByTestId('nav-models').click()
				await expect(page.getByTestId('provider-list')).toContainText(
					'本地离线模型',
				)
				await page.getByTestId('nav-writer').click()
				await expect(input('文风说明')).toHaveValue('只用动作和短句推进情节。')
				await expect(input('输出约束')).toHaveValue('禁止解释人物动机。')
				await button('添加文本').click()
				await input('块名称').fill('风格回顾')
				await input('提示内容').last().fill('保持视角。')
				await tab('用户').click()
				await tab('指定深度').click()
				await writer.getByRole('spinbutton', { name: '深度' }).fill('2')
				await button('排序 风格回顾').press('Alt+ArrowUp')
				await writer.getByRole('switch', { name: '风格回顾' }).click()
				await tab('采样').click()
				await writer.getByRole('spinbutton', { name: '温度' }).fill('0.65')
				await writer.getByRole('spinbutton', { name: '核采样' }).fill('0.9')
				await writer.getByRole('spinbutton', { name: '最大输出' }).fill('5000')
				await writer.getByRole('spinbutton', { name: '最大输出' }).fill('')
				await save()
				await expect
					.poll(async () => (await presets()).presets.map((p) => p.name))
					.toContain('短句与留白')
				const first = (await presets()).presets.find(
					(p) => p.name === '短句与留白',
				)
				expect(first?.blocks.map((b) => b.source)).toEqual([
					'custom',
					'style',
					'notes',
					'bible',
					'source',
					'context',
					'custom',
					'constraints',
				])
				expect(first?.blocks[6]).toMatchObject({
					role: 'user',
					position: 'message_depth',
					depth: 2,
					enabled: false,
				})
				expect(first?.writerSettings).toMatchObject({
					style: '只用动作和短句推进情节。',
					constraints: '禁止解释人物动机。',
					sampling: { temperature: 0.65, topP: 0.9, maxOutputTokens: null },
				})
				await button('设为默认').click()
				await expect
					.poll(async () => (await presets()).defaultId)
					.toBe(first?.id)
				await tab('提示编排').click()
				await input('文风说明').fill('待撤销')
				await page
					.getByTestId('settings')
					.getByRole('button', { name: '还原', exact: true })
					.click()
				await expect(input('文风说明')).toHaveValue('只用动作和短句推进情节。')
				await shot('writer-preset')
				await tab('备料').click()
				const permission = async () =>
					(
						await callCreator(page, 'crew.roleSettings.get', {
							workId,
							role: 'writer',
						})
					).tools.find((t) => t.name === 'source_search')?.enabled
				const before = await permission()
				await expect(writer.getByRole('switch')).toHaveCount(8)
				await expect(writer.getByText('编辑场景')).toHaveCount(0)
				await writer
					.getByRole('switch', { name: '检索原文', exact: true })
					.click()
				await save()
				await expect
					.poll(
						async () =>
							(await presets()).presets.find((p) => p.id === first?.id)
								?.preparationTools,
					)
					.toHaveLength(7)
				expect(
					(await presets()).presets.find((p) => p.id === first?.id)
						?.preparationTools,
				).not.toContain('source_search')
				expect(await permission()).toBe(before)
				await expect(
					writer.getByRole('switch', { name: '检索原文', exact: true }),
				).not.toBeChecked()
				await shot('writer-preset-materials')
				await tab('正则').click()
				await button('导入正则').click()
				const upload = async (content: string) =>
					dialog.locator('input[type=file]').setInputFiles({
						name: 'rules.json',
						mimeType: 'application/json',
						buffer: Buffer.from(content),
					})
				await upload('[{"find":"[","replace":"x"}]')
				await expect(dialog).toContainText('第 1 条正则')
				await upload(
					'[{"scriptName":"雨声","findRegex":"/细雨/g","replaceString":"雨丝"}]',
				)
				await expect(dialog).toHaveCount(0)
				await button('添加正则').click()
				await input('规则名称').last().fill('玻璃')
				await input('匹配').last().fill('玻璃窗')
				await input('替换为').last().fill('窗户')
				await input('标志').last().fill('gi')
				await tab('完整剧本').last().click()
				await button('排序 玻璃').press('Alt+ArrowUp')
				await save()
				await expect
					.poll(
						async () =>
							(await presets()).presets.find((p) => p.id === first?.id)
								?.writerSettings.replacements,
					)
					.toMatchObject([
						{ name: '玻璃', scope: 'full_script', flags: 'gi' },
						{ name: '雨声', flags: 'g', enabled: true },
					])
				await button('试写').click()
				await expect(
					dialog.getByRole('button', { name: '开始试写' }),
				).toBeDisabled()
				expect(server.requests).toHaveLength(0)
				await dialog
					.getByRole('textbox', { name: '试写原文' })
					.fill('夜色沉沉，细雨敲打着旧校舍的玻璃窗。\n爱丽丝说：你终于来了。')
				await dialog.getByRole('button', { name: '开始试写' }).click()
				const result = dialog.getByTestId('trial')
				await expect(result).toContainText('细雨敲打着旧校舍的玻璃窗', {
					timeout: 60000,
				})
				await expect(result).toContainText('雨丝敲打着旧校舍的窗户')
				expect(server.requests.map((r) => r.roleHint)).toEqual(
					expect.arrayContaining(['writer_notes', 'writer']),
				)
				await expect(result).toContainText('第 1 场第 5 行')
				await expect(result).not.toContainText(/p0001|alice|#0001|角色 ID/)
				await shot('writer-preset-regex', result)
				await dialog.getByRole('button', { name: '关闭' }).click()
				await expect(dialog).toHaveCount(0)
				const exported = await download(() => button('导出').click())
				expect(exported.fileName).toBe('短句与留白.json')
				const json = await readFile(exported.path, 'utf8')
				expect(JSON.parse(json).id).toBe(first?.id)
				await button('复制').click()
				await expect
					.poll(async () => (await presets()).presets.length)
					.toBeGreaterThan(1)
				await button('切换预设').click()
				await dialog.getByText('短句与留白', { exact: true }).click()
				await expect(input('预设名称')).toHaveValue('短句与留白')
				await button('切换预设').click()
				await dialog.getByText('短句与留白 · 副本', { exact: true }).click()
				await expect(input('预设名称')).toHaveValue('短句与留白 · 副本')
				await button('删除').click()
				await dialog.getByRole('button', { name: '确认' }).click()
				await expect
					.poll(async () =>
						(await presets()).presets.some((p) => p.name.includes('副本')),
					)
					.toBe(false)
				await button('导入').click()
				await upload('{"secret-id":')
				await expect(dialog).toContainText('文件第 1 行')
				await expect(dialog).not.toContainText('secret-id')
				await upload('{"id":"ignore","name":9,"blocks":[]}')
				await expect(dialog).toContainText('请检查预设名称与标识。')
				await expect(dialog).not.toContainText('ignore')
				await upload(json)
				await expect(dialog).toHaveCount(0)
				expect(
					(await presets()).presets.find((p) => p.id === first?.id),
				).toEqual(JSON.parse(json))
				const id = JSON.parse(json).id
				const copy = await callCreator(page, 'writer.presets.copy', {
					id,
					name: '另一套预设',
				})
				await button('导入').click()
				await upload(
					JSON.stringify({
						...copy,
						blocks: copy.blocks.map((block) =>
							block.source === 'bible' ? { ...block, name: '文风说明' } : block,
						),
					}),
				)
				await expect(dialog).toHaveCount(0)
				await tab('提示编排').click()
				await expect(button('设定集')).toHaveCount(1)
				await button('文风说明').click()
				await expect(writer.getByRole('combobox')).toHaveCount(0)
				await expect(input('文风说明')).toHaveValue('只用动作和短句推进情节。')
				await page.goto(page.url().split('#')[0] + '#/studio')
				await page
					.getByRole('button', { name: '作品设置', exact: true })
					.click()
				await page.getByRole('link', { name: '完整作品设置' }).click()
				const nav = (name: string) =>
					page.getByTestId('nav-role-' + name).click()
				const select = page
					.getByTestId('settings-content')
					.getByRole('combobox', { name: '编剧预设', exact: true })
				await expect(select).toHaveValue('')
				await expect(select.locator('option:checked')).toHaveText(
					'跟随全局（短句与留白）',
				)
				await select.selectOption(id)
				await save()
				await expect
					.poll(presets)
					.toMatchObject({ defaultId: id, overrideId: id, selectedId: id })
				const requirements = page.getByTestId('work-requirements')
				await requirements.getByRole('tab', { name: '本作自定' }).click()
				await requirements.getByRole('textbox').fill('保持分段。')
				await save()
				await expect
					.poll(
						async () =>
							(await callCreator(page, 'workSettings.get', { workId }))
								.overrides.requirements,
					)
					.toBe('保持分段。')
				await callCreator(page, 'writer.presets.default', { id: copy.id })
				await nav('writer')
				await expect(select).toHaveValue(id)
				await page.getByTestId('nav-work').click()
				await expect(select).toHaveValue(id)
				await nav('writer')
				await expect(select).toHaveValue(id)
				await select.selectOption('')
				await save()
				await expect.poll(presets).toMatchObject({
					defaultId: copy.id,
					overrideId: null,
					selectedId: copy.id,
				})
				await expect(select.locator('option:checked')).toHaveText(
					'跟随全局（另一套预设）',
				)
				await page.getByTestId('nav-work').click()
				await expect(select).toHaveValue('')
				await expect(select.locator('option:checked')).toHaveText(
					'跟随全局（另一套预设）',
				)
				await shot('work-writer-follow', select)
				await nav('writer')
				await expect(select).toHaveValue('')
				await select.selectOption(copy.id)
				await save()
				await expect.poll(presets).toMatchObject({
					defaultId: copy.id,
					overrideId: copy.id,
					selectedId: copy.id,
				})
				await page.getByTestId('nav-work').click()
				await expect(select).toHaveValue(copy.id)
				await page.getByTestId('nav-writer').click()
				await expect(page).toHaveURL(/#\/work-settings$/)
				await expect(input('预设名称')).toHaveValue('另一套预设')
				await page
					.getByTestId('settings')
					.getByRole('button', { name: '返回', exact: true })
					.click()
				await expect(page.getByTestId('chapter-board')).toBeVisible()
			} finally {
				await server.close()
			}
		},
	)
})

test('92-6 · 按未保存编排预览全文，空资料不补写、不调用模型', async () => {
	await onStudio(test.info(), async (page, { workId }, shot) => {
		const server = await localCrew(page)
		try {
			const presets = () => callCreator(page, 'writer.presets.list', { workId })
			const before = await presets()
			await page.getByRole('link', { name: '设置', exact: true }).click()
			await page.getByTestId('nav-writer').click()
			const writer = page.getByTestId('writer')
			const button = (name: string) =>
				writer.getByRole('button', { name, exact: true })
			const input = (name: string) =>
				writer.getByRole('textbox', { name, exact: true })
			await button('新建').click()
			await button('系统提示词').click()
			await writer.getByRole('tab', { name: '用户' }).click()
			await input('提示内容').fill('第二则\n保留这行换行。')
			await input('文风说明').fill('第一则：控制节奏。')
			await input('输出约束').fill('禁用后不可见')
			await writer.getByRole('switch', { name: '输出约束' }).click()
			await button('排序 文风说明').press('Alt+ArrowUp')
			await button('预览编排').click()
			const dialog = page.getByRole('dialog', { name: '预览编排' })
			const preview = dialog.getByTestId('writer-preview')
			await expect(dialog).toContainText(/空资料：.*本章原文/)
			await expect(preview).toContainText(
				/系统.*第一则：控制节奏。.*用户.*第二则\n保留这行换行。/s,
			)
			await expect(preview).not.toContainText('禁用后不可见')
			await dialog
				.getByRole('textbox', { name: '试写原文' })
				.fill('雨停了，路灯也亮了。')
			await expect(preview).toHaveCount(0)
			await dialog.getByRole('button', { name: '更新预览' }).click()
			await expect(preview).toContainText('雨停了，路灯也亮了。')
			await expect(dialog.getByText(/^空资料：/)).not.toContainText('本章原文')
			await shot('writer-prompt-preview', preview)
			await dialog.getByRole('button', { name: '关闭' }).click()
			const { revision } = await callCreator(page, 'crew.roleSettings.get', {
				workId,
				role: 'writer',
			})
			await callCreator(page, 'crew.roleSettings.save', {
				workId,
				revision,
				role: 'writer',
				patch: { systemPrompt: '只对本作使用短句。' },
			})
			await page.goto(page.url().split('#')[0] + '#/studio')
			await page.getByRole('button', { name: '作品设置', exact: true }).click()
			await page.getByRole('link', { name: '完整作品设置' }).click()
			await page.getByTestId('nav-writer').click()
			await expect(input('文风说明')).toHaveValue('第一则：控制节奏。')
			await button('预览编排').click()
			await expect(preview).toContainText('她在门边发现了一把钥匙')
			await dialog
				.getByRole('combobox', { name: '原文章节' })
				.selectOption({ index: 2 })
			await dialog.getByRole('button', { name: '更新预览' }).click()
			await expect(preview).toContainText('她记下画框背面的地址')
			await expect(preview).not.toContainText('她在门边发现了一把钥匙')
			await dialog.getByRole('combobox', { name: '原文章节' }).selectOption('')
			await dialog.getByRole('textbox', { name: '试写原文' }).fill('灯火熄灭。')
			await dialog.getByRole('button', { name: '更新预览' }).click()
			await expect(preview).toContainText('只对本作使用短句。')
			await expect(preview).toContainText('灯火熄灭。')
			await expect(preview).not.toContainText('她在门边发现了一把钥匙')
			expect(await presets()).toEqual(before)
			expect(server.requests).toHaveLength(0)
		} finally {
			await server.close()
		}
	})
})
