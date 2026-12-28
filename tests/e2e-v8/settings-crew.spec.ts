import { expect, test } from '@playwright/test'
import { withLibrary } from './support/library-window'
import {
	callCreator,
	createV8Project,
	publishV8Chapter,
} from './support/project'
import { configureCrew, localCrew, onStudio } from './support/studio'

test('69 · 空书库直接读写全局职务，不借用作品', async () => {
	await withLibrary(async ({ page, shot }) => {
		const works = async () =>
			(await callCreator(page, 'library.list', {})).works
		expect(await works()).toEqual([])
		await page.getByRole('link', { name: '设置', exact: true }).click()
		await page.getByTestId('nav-role-writer').click()
		const form = page.getByTestId('settings-content')
		const tool = form.getByRole('switch', { name: '检索原文', exact: true })
		const craft = form.getByRole('switch', {
			name: '查阅创作方法',
			exact: true,
		})
		await expect(craft).toBeChecked()
		await craft.click()
		await expect(tool).toBeChecked()
		await tool.click()
		await page
			.getByTestId('settings')
			.getByRole('button', { name: '保存', exact: true })
			.click()
		await expect
			.poll(
				async () =>
					(
						await callCreator(page, 'crew.roleSettings.get', { role: 'writer' })
					).tools.find((t) => t.name === 'source_search')?.enabled,
			)
			.toBe(false)
		await expect(tool).not.toBeChecked()
		const edit = form.getByRole('button', { name: '编辑系统提示词' })
		const dialog = page.getByRole('dialog')
		const prompt = dialog.getByRole('textbox')
		const save = page
			.getByTestId('settings')
			.getByRole('button', { name: '保存', exact: true })
		const current = () =>
			callCreator(page, 'crew.roleSettings.get', { role: 'writer' })
		await edit.click()
		const original = (await current()).builtInPrompt
		expect(original).toContain('编剧（Writer）')
		await expect(prompt).toHaveValue(original)
		await shot('settings-prompt-editor')
		await prompt.fill('只用对白表现犹豫。')
		await dialog.getByRole('button', { name: '取消' }).click()
		await edit.click()
		await expect(prompt).toHaveValue(original)
		await prompt.fill('先写对白。')
		await dialog.getByRole('button', { name: '应用' }).click()
		await save.click()
		await expect
			.poll(current)
			.toMatchObject({ systemPrompt: '先写对白。', promptSource: 'global' })
		await expect(form.getByText('已修改', { exact: true })).toBeVisible()
		await edit.click()
		await dialog.getByRole('button', { name: '恢复默认' }).click()
		await expect(prompt).toHaveValue(original)
		await dialog.getByRole('button', { name: '应用' }).click()
		await save.click()
		await expect
			.poll(current)
			.toMatchObject({ systemPrompt: original, promptSource: 'default' })
		await expect(form.getByText('已修改', { exact: true })).toHaveCount(0)
		await expect(tool).not.toBeChecked()
		expect(await works()).toEqual([])
		await expect(craft).not.toBeChecked()
		expect(
			(await current()).tools.find((t) => t.name === 'craft_read')?.enabled,
		).toBe(false)
		await craft.scrollIntoViewIfNeeded()
		await shot('settings-empty-role')
	})
})

test('C06–07,13,28–32 / B03–04 / R605–606 / S16–19,23 · 制作组、流程与作品设置', async () => {
	test.setTimeout(420000)
	await onStudio(test.info(), async (page, { workId }, shot) => {
		page.setDefaultTimeout(12000)
		// Obtain an actual approved style from a separate W4 project, not a synthetic StyleDto.
		const source = await createV8Project(
			page,
			test.info().outputPath('style-source'),
		)
		await publishV8Chapter(page, source.workId)
		const { assets } = await callCreator(page, 'bibleAssets.list', {
			workId: source.workId,
		})
		const styleRef = assets.find(
			(asset) => asset.kind === 'style',
		)?.currentContent
		if (!styleRef) throw new Error('没有定稿画风')
		const server = await localCrew(page)
		try {
			const settings = page.getByTestId('settings')
			const form = page.getByTestId('settings-content')
			const nav = (name: string) => page.getByTestId('nav-' + name).click()
			const tab = (name: string) => form.getByRole('tab', { name, exact: true })
			const button = (name: string) =>
				form.getByRole('button', { name, exact: true })
			const toggle = (name: string) =>
				form.getByRole('switch', { name, exact: true })
			const text = (name: string) =>
				form.getByRole('textbox', { name, exact: true })
			const combo = (name: string) =>
				form.getByRole('combobox', { name, exact: true })
			const dialog = page.getByRole('dialog')
			const save = () =>
				settings.getByRole('button', { name: '保存', exact: true }).click()
			const work = () => callCreator(page, 'workSettings.get', { workId })
			const plan = () => callCreator(page, 'workflow.get', { workId })
			const config = async () => {
				const c = await callCreator(page, 'config.get', {})
				if ('configError' in c) throw new Error(c.configError.reason)
				return c
			}
			await page.getByRole('link', { name: '设置', exact: true }).click()
			for (const role of [
				'producer',
				'archivist',
				'reviewer',
				'director',
				'art_supervisor',
				'painter',
				'writer',
			]) {
				await nav('role-' + role)
				await expect(combo('使用的模型')).toBeVisible()
				await expect(button('编辑系统提示词')).toBeVisible()
				if (role === 'painter') {
					await combo('差分模型').selectOption({ label: '跟随写作模型' })
					await save()
					await expect
						.poll(
							async () => (await config()).production.roleModels.painterVariant,
						)
						.toBe('writing')
				}
			}
			await shot('settings-role')
			await combo('使用的模型').selectOption({ label: '跟随主模型' })
			await expect(combo('使用的模型 · 思考量')).toHaveCount(0)
			await toggle('检索原文').click()
			const setPrompt = async (value: string) => {
				await button('编辑系统提示词').click()
				await dialog.getByRole('textbox').fill(value)
				await dialog.getByRole('button', { name: '应用' }).click()
			}
			await setPrompt('对话要简短')
			await toggle('自动通过').click()
			await save()
			await expect
				.poll(async () => (await config()).production)
				.toMatchObject({
					roleModels: { writer: 'main', painterVariant: 'writing' },
					roleSettings: {
						writer: {
							toolPermissions: { source_search: false },
							systemPrompt: '对话要简短',
							responsibilities: [
								{ stepId: 'chapter_write', autoAccept: false },
							],
						},
					},
				})
			await expect(form.getByText('已修改', { exact: true })).toBeVisible()
			await shot('settings-role-binding', combo('使用的模型'))
			await button('编辑系统提示词').click()
			await expect(dialog.getByRole('textbox')).toHaveValue('对话要简短')
			await dialog.getByRole('button', { name: '取消' }).click()
			await expect(toggle('检索原文')).not.toBeChecked()
			await nav('creation')
			await tab('精简').click()
			await tab('4K').click()
			await tab('日本語').click()
			await tab('密集').click()
			await button('编辑改编要求').click()
			await dialog.getByRole('textbox').fill('保留悬念')
			await dialog.getByRole('button', { name: '应用' }).click()
			await toggle('文风审稿').click()
			await toggle('忠实度检查').click()
			await tab('精修').click()
			await save()
			await expect
				.poll(async () => (await config()).creationDefaults)
				.toMatchObject({
					adaptation: 'condensed',
					outputResolution: '4K',
					language: 'ja',
					stagingDensity: 'aggressive',
					requirements: '保留悬念',
					fidelityReview: false,
					styleReview: true,
					workflowPreset: 'refined',
				})
			await shot('settings-creation')
			await nav('workflow')
			for (const name of ['默认', '全自动', '精修']) {
				await tab(name).click()
				await expect(tab(name)).toHaveAttribute('aria-selected', 'true')
			}
			await expect(form).toContainText('共 5 轮')
			await shot('workflow-overview', undefined, async () => {
				await expect(
					form.getByRole('heading', { name: '准备与首章' }),
				).toBeInViewport()
				const viewport = form.locator('[data-scroll-viewport]').first()
				await expect(viewport).toHaveCSS('scrollbar-width', 'none')
			})
			await page.getByTestId('flow-step-toggle-4').click()
			await page
				.getByTestId('flow-step-4')
				.getByRole('spinbutton', { name: '计划返修次数' })
				.fill('2')
			await expect(form).toContainText('共 3 轮')
			await expect(form).toContainText('自定义')
			await expect(page.getByTestId('flow-step-4')).not.toContainText(
				'使用占位图',
			)
			await page.getByTestId('flow-step-toggle-6').click()
			await page
				.getByTestId('flow-step-6')
				.getByRole('tab', { name: '停止并等待', exact: true })
				.click()
			await toggle('完成后停顿').click()
			await text('停顿备注').fill('复查光影')
			await shot('settings-workflow', toggle('完成后停顿'))
			await button('另存预设').click()
			await dialog.getByLabel('预设名称').fill('光影精修')
			await dialog.getByRole('button', { name: '另存预设' }).click()
			await expect
				.poll(async () =>
					(await callCreator(page, 'workflow.presets.list', {})).presets
						.find((p) => p.name === '光影精修')
						?.steps.find((s) => s.stepId === 'chapter_paint'),
				)
				.toMatchObject({
					pauseAfter: true,
					pauseNote: '复查光影',
					failurePolicy: 'stop_and_wait',
				})
			await expect(tab('光影精修')).toBeVisible()
			await page.goto(page.url().split('#')[0] + '#/studio')
			await page.getByRole('button', { name: '作品设置', exact: true }).click()
			await expect(text('作品名称')).toHaveValue('雾港夜色')
			const mode = async (field: string, custom: boolean) => {
				const row = page.getByTestId('work-' + field)
				const item = row.getByRole('tab', {
					name: custom ? '本作自定' : /跟随全局/,
				})
				if ((await item.getAttribute('aria-selected')) !== 'true')
					await item.click()
			}
			await mode('adaptation', true)
			await tab('忠实').click()
			await mode('outputResolution', true)
			await tab('2K').click()
			await mode('fidelityReview', false)
			await mode('styleReview', true)
			if ((await toggle('文风审稿').getAttribute('aria-checked')) === 'true')
				await toggle('文风审稿').click()
			await save()
			await expect
				.poll(async () => (await work()).overrides)
				.toMatchObject({
					adaptation: 'faithful',
					outputResolution: '2K',
					styleReview: false,
				})
			await expect
				.poll(
					async () =>
						(await plan()).steps.find((s) => s.stepId === 'chapter_review')
							?.enabled,
				)
				.toBe(false)
			await mode('outputResolution', false)
			await mode('styleReview', false)
			await save()
			await expect
				.poll(async () => (await work()).settings)
				.toMatchObject({
					adaptation: 'faithful',
					outputResolution: '4K',
					styleReview: true,
				})
			expect((await work()).overrides).not.toHaveProperty('outputResolution')
			await shot('work-settings')
			await nav('appearance')
			await expect(form).toContainText('画风参考')
			await expect(form).toContainText('暂无可用画风')
			await form.locator('input[type=color]').fill('#236782')
			await text('标记名称').fill('强调')
			await button('添加标记').click()
			await text('样式声明').fill('font-weight: bold;')
			await form
				.getByRole('checkbox', { name: '逐字应用', exact: true })
				.click()
			await save()
			await expect
				.poll(async () => (await work()).settings)
				.toMatchObject({
					accent: '#236782',
					customMarks: { 强调: { perChar: true, css: 'font-weight: bold;' } },
				})
			await shot('work-settings-appearance')
			await button('恢复派生取色').click()
			await save()
			await expect
				.poll(async () => (await work()).settings.accent)
				.toBeUndefined()
			const style = await callCreator(page, 'styleLibrary.createFromWork', {
				workId: source.workId,
				styleRef,
				name: '雾港水彩',
			})
			expect(style.status).toBe('ready')
			const negativePrompts = ['硬边阴影', '粗黑轮廓']
			await callCreator(page, 'styleLibrary.updateDescription', {
				styleId: style.id,
				userDescription: '浅蓝水彩',
				negativePrompts,
			})
			await nav('work')
			await nav('appearance')
			await expect(form).toContainText('硬边阴影')
			await button('用于本作').click()
			await expect(form).toContainText('本作已选')
			await expect(form.getByText('雾港水彩', { exact: true })).toHaveCount(1)
			const reference = await callCreator(page, 'styleLibrary.workReference', {
				workId,
			})
			expect(reference).toMatchObject({ styleId: style.id, negativePrompts })
			expect(reference.samples.length).toBeGreaterThan(0)
			await shot('work-settings-style')
			await nav('rules')
			await button('添加规则').click()
			await text('规则内容').fill('保留支线')
			await button('保存规则').click()
			await expect(form).toContainText('保留支线')
			await button('添加规则').click()
			await combo('适用职务').selectOption('writer')
			await combo('适用章节').selectOption({ index: 1 })
			await text('规则内容').fill('首章保留提灯意象')
			await button('保存规则').click()
			const rules = async () =>
				(await callCreator(page, 'crew.rules.list', { workId })).rules
			await expect.poll(rules).toHaveLength(2)
			expect(
				(await rules()).find((r) => r.role === 'writer')?.scopeChapterId,
			).toBeTruthy()
			expect(
				(await rules()).find((r) => r.role === 'all')?.scopeChapterId,
			).toBeNull()
			await shot('work-settings-rules')
			const writerRule = form
				.getByTestId('work-rule')
				.filter({ hasText: '首章保留提灯意象' })
			const initial = (await rules()).find((r) => r.role === 'writer')
			if (!initial) throw new Error('未找到刚保存的编剧规则。')
			await writerRule.getByRole('button', { name: '编辑规则' }).click()
			await expect(text('规则内容')).toHaveValue(initial.text)
			await expect(text('规则内容')).toBeFocused()
			await text('规则内容').fill('提灯只在渡口出现')
			await shot('edit-chapter-rule')
			await button('保存规则').click()
			await expect
				.poll(rules)
				.toContainEqual({ ...initial, text: '提灯只在渡口出现' })
			await form
				.getByTestId('work-rule')
				.filter({ hasText: '提灯只在渡口出现' })
				.getByLabel('启用规则')
				.click()
			await expect.poll(rules).toContainEqual({
				...initial,
				text: '提灯只在渡口出现',
				enabled: false,
			})
			await button('删除规则').first().click()
			await dialog.getByRole('button', { name: '确认' }).click()
			await expect.poll(rules).toHaveLength(1)
			await nav('role-writer')
			const bindingMode = (name: string) =>
				form
					.getByRole('tablist', { name: '使用的模型', exact: true })
					.getByRole('tab', { name })
			const roleSettings = () =>
				callCreator(page, 'crew.roleSettings.get', { workId, role: 'writer' })
			await bindingMode('本作自定').click()
			await combo('使用的模型').selectOption({ label: '跟随快速模型' })
			await save()
			await expect.poll(roleSettings).toMatchObject({
				binding: 'fast',
				effectiveBinding: { source: 'work' },
			})
			await expect(bindingMode('本作自定')).toHaveAttribute(
				'aria-selected',
				'true',
			)
			await bindingMode('跟随全局').click()
			await save()
			await expect.poll(roleSettings).toMatchObject({
				binding: null,
				effectiveBinding: { source: 'global' },
			})
			await expect(bindingMode('跟随全局')).toHaveAttribute(
				'aria-selected',
				'true',
			)
			await form
				.getByRole('tablist', { name: '系统提示词' })
				.getByRole('tab', { name: '本作自定' })
				.click()
			await setPrompt('只修改叙述语')
			await save()
			await expect
				.poll(roleSettings)
				.toMatchObject({ systemPrompt: '只修改叙述语', promptSource: 'work' })
			await form
				.getByRole('tablist', { name: '系统提示词' })
				.getByRole('tab', { name: '跟随全局' })
				.click()
			await save()
			await expect
				.poll(roleSettings)
				.toMatchObject({ systemPrompt: '对话要简短', promptSource: 'global' })
			await nav('workflow')
			await tab('全自动').click()
			await save()
			await expect
				.poll(async () => (await plan()).manualChecks)
				.toMatchObject({
					outline: false,
					illustrations: false,
					style: false,
					characters: false,
					firstChapter: false,
				})
			await button('添加自定义检查').click()
			await text('检查要求').fill('检查人物称谓是否一致')
			await save()
			await expect
				.poll(
					async () =>
						(await plan()).steps.find((s) => s.kind === 'custom_check')
							?.requirement,
				)
				.toBe('检查人物称谓是否一致')
			await shot('work-settings-workflow')
			const chapters = (await callCreator(page, 'crew.chapters', { workId }))
				.rows
			await combo('应用范围').selectOption(chapters[1].chapterId)
			await page.getByTestId('flow-step-toggle-4').click()
			await page
				.getByTestId('flow-step-4')
				.getByRole('switch', { name: '启用步骤' })
				.click()
			await save()
			await expect
				.poll(
					async () =>
						(
							await callCreator(page, 'workflow.get', {
								workId,
								chapterId: chapters[1].chapterId,
							})
						).steps.find((s) => s.kind === 'chapter_review')?.enabled,
				)
				.toBe(false)
			expect(
				(await plan()).steps.find((s) => s.kind === 'chapter_review')?.enabled,
			).toBe(true)
		} finally {
			await server.close()
		}
	})
})

test('92-5 · 流程检查的顺序、步骤模型、已存移除与本章覆盖', async () => {
	await onStudio(
		test.info(),
		async (page, { workId }, shot, resize) => {
			await resize(1280, 800)
			await configureCrew(page, 'http://127.0.0.1')
			const form = page.getByTestId('settings-content')
			const button = (name: string) =>
				form.getByRole('button', { name, exact: true })
			const combo = (name: string) =>
				form.getByRole('combobox', { name, exact: true })
			const requirement = form.getByRole('textbox', {
				name: '检查要求',
				exact: true,
			})
			const save = page
				.getByTestId('settings')
				.getByRole('button', { name: '保存', exact: true })
			const plan = (chapterId?: string) =>
				callCreator(page, 'workflow.get', { workId, chapterId })
			const open = (name: string) =>
				form.getByText(name, { exact: true }).click()
			await page.getByRole('button', { name: '作品设置', exact: true }).click()
			await page.getByTestId('nav-workflow').click()
			await expect(
				form.getByRole('heading', { name: '准备与首章' }),
			).toBeVisible()
			await expect(combo('步骤模型')).toHaveCount(0)
			await expect(button('排序 大纲与资料')).toHaveCount(0)
			await open('编写剧本')
			await combo('步骤模型').selectOption({ label: '跟随主模型' })
			await form.getByRole('switch', { name: '完成后停顿' }).click()
			await open('绘制画面')
			await form.getByRole('tab', { name: '停止并等待', exact: true }).click()
			await save.click()
			await expect
				.poll(async () =>
					(await plan()).steps.find((s) => s.stepId === 'chapter_write'),
				)
				.toMatchObject({ modelBinding: 'main', pauseAfter: true })
			const before = await plan()
			expect(
				before.steps.find((s) => s.stepId === 'chapter_paint')?.failurePolicy,
			).toBe('stop_and_wait')
			const original = before.steps.map((s) => s.stepId)
			await button('排序 编写剧本').press('Alt+ArrowDown')
			await expect(save).toBeDisabled()
			await open('编写剧本')
			await button('在此后插入检查').click()
			await expect(save).toBeDisabled()
			await requirement.fill('核对叙事视角')
			await combo('负责职务').selectOption('director')
			await combo('步骤模型').selectOption({ label: '跟随主模型' })
			// 跟随槽位时思考量也跟着走，没有单独的选项。
			await expect(combo('步骤模型 · 思考量')).toHaveCount(0)
			await form.getByRole('tab', { name: '自动通过', exact: true }).click()
			await button('复制检查').click()
			await requirement.fill('核对线索顺序')
			await combo('检查位置').selectOption({ index: 0 })
			await button('排序 核对线索顺序').press('Alt+ArrowDown')
			await expect(form.getByTestId('flow-step-4')).toContainText(
				'核对线索顺序',
			)
			await shot('workflow-custom-edit', requirement, async () => {
				expect(
					await form.evaluate((node) => node.scrollWidth - node.clientWidth),
				).toBeLessThanOrEqual(1)
			})
			await save.click()
			await expect
				.poll(async () =>
					(await plan()).steps.filter((s) => s.kind === 'custom_check'),
				)
				.toMatchObject([
					{
						requirement: '核对线索顺序',
						role: 'director',
						modelBinding: 'main',
						gate: 'auto',
						dependsOn: ['chapter_write'],
					},
					{
						requirement: '核对叙事视角',
						role: 'director',
						modelBinding: 'main',
						gate: 'auto',
					},
				])
			const edited = await plan()
			const [first, second] = edited.steps.filter(
				(s) => s.kind === 'custom_check',
			)
			expect(first.stepId).not.toBe(second.stepId)
			expect(second.dependsOn).toEqual([first.stepId])
			const ids = original.slice()
			ids.splice(
				ids.indexOf('chapter_write') + 1,
				0,
				first.stepId,
				second.stepId,
			)
			expect(edited.steps.map((s) => s.stepId)).toEqual(ids)
			await page.getByTestId('nav-work').click()
			await page.getByTestId('nav-workflow').click()
			await open('核对叙事视角')
			await expect(combo('步骤模型').locator('option:checked')).toHaveText(
				'跟随主模型',
			)
			await expect(combo('负责职务')).toHaveValue('director')
			await button('删除检查').click()
			await save.click()
			await expect
				.poll(async () =>
					(await plan()).steps
						.filter((s) => s.kind === 'custom_check')
						.map((s) => s.stepId),
				)
				.toEqual([first.stepId])
			const work = await plan()
			const chapters = (await callCreator(page, 'crew.chapters', { workId }))
				.rows
			const chapterId = chapters[1].chapterId
			await combo('应用范围').selectOption(chapterId)
			await expect(
				form.getByRole('heading', { name: '准备与首章' }),
			).toHaveCount(0)
			await open('核对线索顺序')
			await requirement.fill('本章检查开头')
			await save.click()
			await expect
				.poll(async () =>
					(await plan(chapterId)).steps
						.filter((item) => item.sourceScope === 'chapter')
						.map((item) => item.requirement),
				)
				.toEqual(['本章检查开头'])
			expect((await plan(chapterId)).steps.map((s) => s.stepId)).toEqual(
				work.steps.map((s) => s.stepId),
			)
			await open('绘制画面')
			await form.getByRole('tab', { name: '使用占位图', exact: true }).click()
			await save.click()
			await expect
				.poll(
					async () =>
						(await plan(chapterId)).steps.find(
							(s) => s.stepId === 'chapter_paint',
						)?.failurePolicy,
				)
				.toBe('use_placeholder')
			const adjusted = await plan(chapterId)
			expect(adjusted.steps.map((s) => s.stepId)).toEqual(
				work.steps.map((s) => s.stepId),
			)
			expect(
				adjusted.steps.find((s) => s.stepId === 'chapter_write'),
			).toMatchObject({
				sourceScope: 'work',
				pauseAfter: true,
				modelBinding: 'main',
			})
			expect(
				adjusted.steps
					.filter((s) => s.sourceScope === 'chapter')
					.map((s) => s.stepId),
			).toEqual([first.stepId, 'chapter_paint'])
			await open('本章检查开头')
			await button('删除检查').click()
			await save.click()
			await expect
				.poll(async () => (await plan(chapterId)).steps.map((s) => s.stepId))
				.toEqual(original)
			expect((await plan()).planRevision).toBe(work.planRevision)
			expect(
				(await plan(chapters[0].chapterId)).steps.map((s) => s.stepId),
			).toEqual(work.steps.map((s) => s.stepId))
			await form.getByRole('tab', { name: '全自动', exact: true }).click()
			await save.click()
			const presetWriter = {
				sourceScope: 'chapter',
				gate: 'auto',
				pauseAfter: false,
				modelBinding: null,
			} as const
			await expect
				.poll(async () =>
					(await plan(chapterId)).steps.find(
						(s) => s.stepId === 'chapter_write',
					),
				)
				.toMatchObject(presetWriter)
			expect((await plan(chapterId)).steps.slice(0, 3)).toEqual(
				work.steps.slice(0, 3),
			)
			expect(
				(await plan(chapterId)).steps.find((s) => s.stepId === 'chapter_paint')
					?.failurePolicy,
			).toBe('use_placeholder')
			await open('绘制画面')
			await form.getByRole('tab', { name: '停止并等待', exact: true }).click()
			await save.click()
			await expect
				.poll(
					async () =>
						(await plan(chapterId)).steps.find(
							(s) => s.stepId === 'chapter_paint',
						)?.failurePolicy,
				)
				.toBe('stop_and_wait')
			expect(
				(await plan(chapterId)).steps.find((s) => s.stepId === 'chapter_write'),
			).toMatchObject(presetWriter)
			await form.getByRole('tab', { name: '精修', exact: true }).click()
			await save.click()
			await expect
				.poll(async () =>
					(await plan(chapterId)).steps.find(
						(s) => s.stepId === 'chapter_review',
					),
				)
				.toMatchObject({
					maxReviewRounds: 5,
					maxRetries: 4,
					sourceScope: 'chapter',
				})
			expect((await plan(chapterId)).steps.slice(0, 3)).toEqual(
				work.steps.slice(0, 3),
			)
			expect((await plan()).planRevision).toBe(work.planRevision)
			await combo('应用范围').selectOption('')
			await open('核对线索顺序')
			await button('删除检查').click()
			await save.click()
			await expect
				.poll(async () => (await plan()).steps.map((s) => s.stepId))
				.toEqual(original)
			expect(
				(await callCreator(page, 'workflow.presets.list', {})).presets.every(
					(p) => p.steps.every((s) => s.kind !== 'custom_check'),
				),
			).toBe(true)
		},
		undefined,
		{ libraryHost: true },
	)
})
