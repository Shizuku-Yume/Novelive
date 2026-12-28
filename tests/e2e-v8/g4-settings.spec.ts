import { once } from 'node:events'
import { createServer } from 'node:http'
import { buffer } from 'node:stream/consumers'
import { expect, type Page, test } from '@playwright/test'
import { kernelSseTurn, textSse } from '../fixtures/kernel-sse'
import { callCreator, publishV8Chapter } from './support/project'
import { configureCrew, onStudio } from './support/studio'

test('G4-79 · 按页、职务、作品和章节保留未提交的设置，快捷入口显式选择继承', async () => {
	test.setTimeout(210000)
	await onStudio(
		test.info(),
		async (page, { workId, secondWorkId }, shot, resize) => {
			page.setDefaultTimeout(12000)
			const settings = page.getByTestId('settings')
			const form = page.getByTestId('settings-content')
			const nav = (id: string) => page.getByTestId('nav-' + id).click()
			const field = (name: string) =>
				form.getByRole('textbox', { name, exact: true })
			const notes = async (value: string) => {
				await button('编辑改编要求').click()
				await page
					.getByRole('dialog')
					.getByRole('textbox', { name: '改编要求' })
					.fill(value)
				await button('应用').click()
			}
			const tab = (name: string) => form.getByRole('tab', { name, exact: true })
			const button = (name: string) =>
				page.getByRole('button', { name, exact: true })
			const action = (name: string) =>
				settings.getByRole('button', { name, exact: true }).click()
			const studio = () => page.goto(page.url().split('#')[0] + '#/studio')
			const full = async () => {
				await button('作品设置').click()
			}
			const config = async () => {
				const c = await callCreator(page, 'config.get', {})
				if ('configError' in c) throw new Error(c.configError.reason)
				return c
			}
			const work = (id = workId) =>
				callCreator(page, 'workSettings.get', { workId: id })
			const initial = await config()
			const global = '雨夜场景保留脚步声'
			await page.getByRole('link', { name: '设置', exact: true }).click()
			await nav('creation')
			await notes(global)
			await nav('workflow')
			await tab('全自动').click()
			await nav('role-writer')
			const editPrompt = button('编辑系统提示词')
			const prompt = page.getByRole('dialog').getByRole('textbox')
			const checkPrompt = async (value: string) => {
				await editPrompt.click()
				await expect(prompt).toHaveValue(value)
				await button('取消').click()
			}
			await editPrompt.click()
			const writerDefault = await prompt.inputValue()
			await prompt.fill('对白留白')
			await button('应用').click()
			await nav('role-director')
			await checkPrompt(
				(await callCreator(page, 'crew.roleSettings.get', { role: 'director' }))
					.builtInPrompt,
			)
			await nav('creation')
			await expect(form.getByText(global, { exact: true })).toBeVisible()
			await nav('workflow')
			await expect(tab('全自动')).toHaveAttribute('aria-selected', 'true')
			await action('还原')
			await expect(tab('默认')).toHaveAttribute('aria-selected', 'true')
			await nav('role-writer')
			await checkPrompt('对白留白')
			expect((await config()).production.roleSettings).toEqual(
				initial.production.roleSettings,
			)
			expect((await config()).creationDefaults).toEqual(
				initial.creationDefaults,
			)
			await nav('creation')
			await action('保存')
			await expect
				.poll(async () => (await config()).creationDefaults?.requirements)
				.toBe(global)
			await nav('role-writer')
			await checkPrompt('对白留白')
			await action('还原')
			await checkPrompt(writerDefault)
			expect((await config()).production.roleSettings).toEqual(
				initial.production.roleSettings,
			)

			const presets = () => callCreator(page, 'writer.presets.list', {})
			const baseline = await presets()
			await nav('writer')
			const writer = page.getByTestId('writer')
			const name = writer.getByRole('textbox', { name: '预设名称' })
			const content = writer.getByRole('textbox', { name: '提示内容' })
			await writer.getByRole('button', { name: '新建' }).click()
			await name.fill('雨声')
			await button('系统提示词').click()
			await content.fill('在对白前留一拍。')
			await nav('creation')
			await nav('writer')
			await expect(name).toHaveValue('雨声')
			await button('系统提示词').click()
			await expect(content).toHaveValue('在对白前留一拍。')
			expect(await presets()).toEqual(baseline)
			await action('还原')

			await studio()
			const row = form.getByTestId('work-requirements')
			const follow = row.getByRole('tab', { name: '跟随全局' })
			const own = row.getByRole('tab', { name: '本作自定' })
			const saveWork = async () => {
				await action('保存')
				await expect(
					settings.getByRole('button', { name: '还原', exact: true }),
				).toHaveCount(0)
			}
			const before = await work()
			await full()
			await expect(follow).toHaveAttribute('aria-selected', 'true')
			await expect(row).toContainText(global)
			await expect(button('编辑改编要求')).toHaveCount(0)
			await own.click()
			await expect(row).toContainText(global)
			await notes('仅本卷保留雨声')
			expect(await work()).toEqual(before)
			await saveWork()
			expect((await work()).overrides).toEqual({
				...before.overrides,
				requirements: '仅本卷保留雨声',
			})
			expect((await work(secondWorkId)).settings.requirements).toBe(global)
			await expect(own).toHaveAttribute('aria-selected', 'true')
			await follow.click()
			await expect(row).toContainText(global)
			await shot('g4-settings-follow', row)
			await saveWork()
			expect((await work()).overrides).toEqual(before.overrides)
			expect((await work()).settings.requirements).toBe(global)

			const language = form.getByTestId('work-language')
			await language.getByRole('tab', { name: '本作自定' }).click()
			const japanese = language.getByRole('tab', { name: '日本語' })
			await resize(900, 800)
			await expect(japanese).toBeInViewport({ ratio: 1 })
			if (process.env.NL_SHOTS_DIR)
				await page.screenshot({
					path: `${process.env.NL_SHOTS_DIR}/work-language-custom-900.png`,
					animations: 'disabled',
				})
			await japanese.click()
			await expect(japanese).toHaveAttribute('aria-selected', 'true')
			await resize(1280, 800)
			await action('还原')
			const original = await work()
			await field('作品名称').fill('未提交的卷名')
			await form
				.getByTestId('work-requirements')
				.getByRole('tab', { name: '本作自定' })
				.click()
			await notes('第一卷的草稿')
			await nav('workflow')
			const scope = form.getByRole('combobox', { name: '应用范围' })
			const chapterId = 'ch0001'
			const plan = () =>
				callCreator(page, 'workflow.get', { workId, chapterId })
			const chapter = await plan()
			await scope.selectOption(chapterId)
			await tab('全自动').click()
			await scope.selectOption({ index: 2 })
			await expect(tab('默认')).toHaveAttribute('aria-selected', 'true')
			await scope.selectOption(chapterId)
			await expect(tab('全自动')).toHaveAttribute('aria-selected', 'true')
			expect(await plan()).toEqual(chapter)
			await nav('work')
			await expect(field('作品名称')).toHaveValue('未提交的卷名')
			await expect(
				form.getByText('第一卷的草稿', { exact: true }),
			).toBeVisible()
			expect(await work()).toEqual(original)
			const switchVolume = async (label: string, title: string) => {
				await studio()
				await page
					.getByTestId('studio')
					.getByText(label, { exact: true })
					.first()
					.click()
				await expect(page.getByTestId('shell-current-work')).toContainText(
					title,
				)
				await full()
			}
			await switchVolume('第二卷 海港灯影', '海港灯影')
			await expect(field('作品名称')).toHaveValue('第二卷 海港灯影')
			await expect(
				form
					.getByTestId('work-requirements')
					.getByRole('tab', { name: '跟随全局' }),
			).toHaveAttribute('aria-selected', 'true')
			await switchVolume('雾港夜色', '雾港夜色')
			await expect(field('作品名称')).toHaveValue('未提交的卷名')
			await expect(
				form.getByText('第一卷的草稿', { exact: true }),
			).toBeVisible()
			await action('还原')
			await expect(field('作品名称')).toHaveValue('雾港夜色')
			await expect(button('编辑改编要求')).toHaveCount(0)
			expect(await work()).toEqual(original)

			// 另一处保存后，切页读到的新版本不能替换未提交草稿的基线。
			await form
				.getByTestId('work-requirements')
				.getByRole('tab', { name: '本作自定' })
				.click()
			await notes('仍待确认的改动')
			await nav('rules')
			const concurrent = await callCreator(page, 'workSettings.save', {
				workId,
				revision: original.revision,
				patch: { requirements: '另一处已保存的改动' },
			})
			await nav('work')
			await expect(
				form.getByText('仍待确认的改动', { exact: true }),
			).toBeVisible()
			await action('保存')
			await expect(
				page.getByText('内容刚在别处更新过，请刷新后重试。', { exact: true }),
			).toBeVisible()
			await expect(
				form.getByText('仍待确认的改动', { exact: true }),
			).toBeVisible()
			expect(await work()).toEqual(concurrent)
			await action('还原')
			await expect(
				form.getByText('另一处已保存的改动', { exact: true }),
			).toBeVisible()
			expect(await work()).toEqual(concurrent)
		},
		undefined,
		{ libraryHost: true },
	)
})

test('G4-83 · 作品设置与外观分开保存，双向接续本窗口的修订但不跨过外部保存', async () => {
	await onStudio(
		test.info(),
		async (page, { workId }) => {
			const settings = page.getByTestId('settings')
			const nav = (id: string) => page.getByTestId(`nav-${id}`).click()
			const requirements = settings.getByTestId('work-requirements')
			const notes = async (value: string) => {
				await button('编辑改编要求').click()
				const dialog = page.getByRole('dialog')
				await dialog.getByRole('textbox', { name: '改编要求' }).fill(value)
				await dialog.getByRole('button', { name: '应用' }).click()
			}
			const accent = settings.getByLabel('主色', { exact: true })
			const button = (name: string) =>
				settings.getByRole('button', { name, exact: true })
			const read = () => callCreator(page, 'workSettings.get', { workId })
			const save = async () => {
				await button('保存').click()
				await expect(button('还原')).toHaveCount(0)
				return read()
			}

			await page.getByRole('button', { name: '作品设置', exact: true }).click()
			const initial = await read()
			await settings
				.getByTestId('work-requirements')
				.getByRole('tab', { name: '本作自定' })
				.click()
			await notes('保留雨声')
			await nav('appearance')
			await accent.fill('#294c78')
			expect(await read()).toEqual(initial)
			const colorOnly = await save()
			expect(colorOnly.revision).not.toBe(initial.revision)
			expect(colorOnly.settings.accent).toBe('#294c78')
			expect(colorOnly.overrides).toEqual(initial.overrides)
			await nav('work')
			await expect(requirements).toContainText('保留雨声')
			const both = await save()
			expect(both.settings).toMatchObject({
				requirements: '保留雨声',
				accent: '#294c78',
			})

			await nav('appearance')
			await accent.fill('#5c703a')
			await nav('work')
			await notes('保留潮声')
			expect(await read()).toEqual(both)
			const textOnly = await save()
			expect(textOnly.revision).not.toBe(both.revision)
			expect(textOnly.settings).toMatchObject({
				requirements: '保留潮声',
				accent: '#294c78',
			})
			await nav('appearance')
			await expect(accent).toHaveValue('#5c703a')
			const updated = await save()
			expect(updated.settings).toMatchObject({
				requirements: '保留潮声',
				accent: '#5c703a',
			})

			// 另一处写入后，外观从新版本保存成功，也不能替旧的改编草稿跳过冲突。
			await nav('work')
			await notes('未提交的改编')
			const external = await callCreator(page, 'workSettings.save', {
				workId,
				revision: updated.revision,
				patch: { requirements: '外部改编' },
			})
			await nav('appearance')
			await accent.fill('#903747')
			const after = await save()
			expect(after.revision).not.toBe(external.revision)
			expect(after.settings).toMatchObject({
				requirements: '外部改编',
				accent: '#903747',
			})
			await nav('work')
			await expect(requirements).toContainText('未提交的改编')
			await button('保存').click()
			await expect(
				page.getByText('内容刚在别处更新过，请刷新后重试。', { exact: true }),
			).toBeVisible()
			await expect(requirements).toContainText('未提交的改编')
			expect(await read()).toEqual(after)
		},
		undefined,
		{ libraryHost: true },
	)
})

// 只在环回地址提供模型协议响应。普通规则仍须经真实制片会话、工具权限和存储写入。
async function memberRule(
	page: Page,
	workId: string,
	text: string,
	rejected: string,
	example: string,
) {
	const requests: string[] = []
	const errors: unknown[] = []
	const updatedPrompt = '规则已提议，只需简短答复。'
	const provider = createServer(async (req, res) => {
		try {
			if (req.method !== 'POST' || req.url !== '/v1/chat/completions')
				throw new Error('未预期的模型请求：' + req.url)
			requests.push((await buffer(req)).toString())
			if (requests.length === 1) {
				const { revision } = await callCreator(page, 'crew.roleSettings.get', {
					workId,
					role: 'producer',
				})
				await callCreator(page, 'crew.roleSettings.save', {
					workId,
					role: 'producer',
					revision,
					patch: {
						systemPrompt: updatedPrompt,
						toolPermissions: { rules_list: false },
					},
				})
			}
			const result =
				requests.length === 1
					? kernelSseTurn('请分别核对这两条建议。', [
							{
								name: 'rules_write',
								args: {
									action: 'add',
									targetRole: 'writer',
									scopeChapterId: 'ch0001',
									text: rejected,
								},
							},
							{
								name: 'rules_write',
								args: { action: 'add', targetRole: 'all', text, example },
							},
						])
					: textSse('两条建议都已提交。')
			res.writeHead(result.status, { 'content-type': 'text/event-stream' })
			res.end(await result.text())
		} catch (cause) {
			errors.push(cause)
			res.destroy()
		}
	})
	provider.listen(0, '127.0.0.1')
	await once(provider, 'listening')
	try {
		const addr = provider.address()
		if (!addr || typeof addr === 'string') throw new Error('离线服务未启动')
		await configureCrew(page, 'http://127.0.0.1:' + addr.port)
		const producer = await callCreator(page, 'crew.roleSettings.get', {
			workId,
			role: 'producer',
		})
		const systemPrompt = '只负责登记本作的规则。'
		await callCreator(page, 'crew.roleSettings.save', {
			workId,
			role: 'producer',
			revision: producer.revision,
			patch: { systemPrompt, binding: { slot: 'main', thinkingLevel: 'high' } },
		})
		const { session } = await callCreator(page, 'session.open', {
			workId,
			role: 'producer',
			anchorKind: 'work',
			anchorId: workId,
		})
		const key = { workId, sessionId: session.sessionId }
		const turn = await callCreator(page, 'session.send', {
			...key,
			text: `请提议两条规则：首章编剧${rejected}另请${text}`,
		})
		expect(turn.mode).toBe('started')
		await expect
			.poll(async () => {
				const data = await callCreator(page, 'session.get', key)
				return {
					status: data.session.status,
					answered: data.entries.some(
						(e) =>
							e.seq > turn.entry.seq &&
							e.messageRole === 'assistant' &&
							e.text === '两条建议都已提交。',
					),
				}
			})
			.toEqual({ status: 'done', answered: true })
		expect(requests).toHaveLength(2)
		for (const [i, request] of requests.entries()) {
			const { messages, reasoning_effort: effort } = JSON.parse(request)
			expect(effort).toBe('high')
			expect(messages[0].content).toContain(
				i === 0 ? systemPrompt : updatedPrompt,
			)
			expect(messages[0].content).not.toContain(
				producer.builtInPrompt.slice(0, 32),
			)
		}
		expect(JSON.parse(requests[0]).tools).toContainEqual(
			expect.objectContaining({
				function: expect.objectContaining({ name: 'rules_write' }),
			}),
		)
		const readRules = expect.objectContaining({
			function: expect.objectContaining({ name: 'rules_list' }),
		})
		expect(JSON.parse(requests[0]).tools).toContainEqual(readRules)
		expect(JSON.parse(requests[1]).tools).not.toContainEqual(readRules)
		for (const id of ['call_fixture_0', 'call_fixture_1'])
			expect(JSON.parse(requests[1]).messages).toContainEqual(
				expect.objectContaining({ role: 'tool', tool_call_id: id }),
			)
		return key.sessionId
	} finally {
		await provider[Symbol.asyncDispose]()
		expect(errors).toEqual([])
	}
}

test('G4-79 · W3 制片会话逐条拒绝和采纳规则建议；首章正式修改可追溯到改动', async () => {
	test.setTimeout(300000)
	await onStudio(
		test.info(),
		async (page, { workId }, shot) => {
			await publishV8Chapter(page, workId)
			page.setDefaultTimeout(15000)
			const chapterId = 'ch0001'
			const rules = async () =>
				(await callCreator(page, 'crew.rules.list', { workId })).rules
			const chapter = async () =>
				(await callCreator(page, 'editor.snapshot', { workId, chapterId }))
					.chapter
			const button = (name: string) =>
				page.getByRole('button', { name, exact: true })
			const before = await chapter()
			const text = '全员遵守简体中文标点规范。'
			const rejected = '旁白统一使用第一人称。'
			const example = '她轻声问：“还在下雨吗？”'
			await page.getByRole('button', { name: /空闲成员/ }).click()
			await page
				.getByTestId('studio-crew-scroll')
				.getByRole('button', { name: /制片/ })
				.click()
			const panel = page.getByTestId('shell-session')
			await expect(panel.getByTestId('session-compose')).toBeVisible()
			const member = await memberRule(page, workId, text, rejected, example)
			const card = (content: string) =>
				panel.getByTestId('decision').filter({ hasText: content })
			await expect(card(rejected)).toContainText('第一章 旧校舍走廊')
			await expect(
				card(rejected).getByText('编剧', { exact: true }),
			).toBeVisible()
			await expect(card(text).getByText('全组', { exact: true })).toBeVisible()
			await expect(card(text).getByText('全作', { exact: true })).toBeVisible()
			await expect(card(text)).toContainText(example)
			expect(await rules()).toEqual([])
			await card(rejected)
				.getByRole('button', { name: '拒绝', exact: true })
				.click()
			await expect(card(rejected)).toContainText('你已拒绝')
			expect(await rules()).toEqual([])
			await shot('g4-settings-rule-proposal', card(text))
			await card(text)
				.getByRole('button', { name: '采纳建议', exact: true })
				.click()
			await expect(card(text)).toContainText('你已同意')
			await expect(
				card(text).getByRole('button', { name: '采纳建议' }),
			).toHaveCount(0)
			await page.keyboard.press('Escape')
			await expect(panel).toHaveCount(0)
			expect(await rules()).toEqual([
				expect.objectContaining({ text, role: 'all', sourceSessionId: member }),
			])
			expect((await rules())[0].firstChapterEdit).toBeUndefined()
			await button('剧本').click()
			const line = page
				.getByTestId('script')
				.getByRole('textbox', { name: '第 2 行', exact: true })
			await expect(line).toHaveValue(/你终于来了/)
			const old = await line.inputValue()
			const next = '我等到雨都停了。'
			await line.fill(next)
			expect(await rules()).toHaveLength(1)
			await button('应用修改').click()
			await button('确认应用').click()
			await expect
				.poll(async () => (await chapter()).scenes[0].nvs)
				.toContain(next)
			expect((await chapter()).revision).not.toEqual(before.revision)
			const revision = (await callCreator(page, 'crew.chapters', { workId }))
				.rows[0].revision
			const saved = await rules()
			expect(saved).toHaveLength(2)
			const learned = saved.find((r) => r.firstChapterEdit)
			if (!learned?.firstChapterEdit) throw new Error('首章学习缺少改动来源')
			const edit = learned.firstChapterEdit
			expect(edit).toMatchObject({ chapterId, revision })
			expect(learned).toMatchObject({ role: 'writer', scopeChapterId: null })
			const { entries } = await callCreator(page, 'session.get', {
				workId,
				sessionId: edit.sessionId,
				aroundEntryId: edit.entryId,
				limit: 1,
			})
			expect(entries).toHaveLength(1)
			expect(entries[0].entryId).toBe(edit.entryId)
			expect(entries[0].card?.change?.before).toContain(old)
			expect(entries[0].card?.change?.after).toContain(next)
			await page.goto(page.url().split('#')[0] + '#/studio')
			await button('作品设置').click()
			await page.getByTestId('nav-rules').click()
			const form = page.getByTestId('settings-content')
			const normal = form.getByTestId('work-rule')
			const row = form.getByTestId('learned-rule')
			await expect(normal).toHaveCount(1)
			await expect(normal).toContainText(text)
			await expect(normal).not.toContainText('从首章修改学到')
			await expect(
				normal.getByRole('button', { name: '查看改动' }),
			).toHaveCount(0)
			await expect(
				form.getByText('从首章修改学到', { exact: true }),
			).toBeVisible()
			await expect(row).toHaveCount(1)
			await expect(row).toContainText('第一章 旧校舍走廊')
			await expect(row).toContainText('第 ' + revision + ' 版')
			await expect(row).not.toContainText(edit.entryId)
			await expect(row).not.toContainText(edit.sessionId)
			await row.getByRole('button', { name: '查看改动' }).click()
			const change = row.getByTestId('rule-change')
			await expect(change).toContainText(old)
			await expect(change).toContainText(next)
			await shot('g4-settings-first-edit', change)
			await row.getByRole('button', { name: '收起改动' }).click()
			await expect(change).toHaveCount(0)
			await row.getByRole('switch', { name: '启用规则' }).click()
			await expect
				.poll(async () =>
					(await rules()).find((r) => r.ruleId === learned.ruleId),
				)
				.toMatchObject({ enabled: false, firstChapterEdit: edit })
			const result = await callCreator(page, 'crew.rules.update', {
				workId,
				ruleId: learned.ruleId,
				text: '后续同类段落保留等待的意象。',
			})
			expect(result.rule.firstChapterEdit).toEqual(edit)
			await page.getByTestId('nav-work').click()
			await page.getByTestId('nav-rules').click()
			await expect(row).toContainText(result.rule.text)
			await row.getByRole('button', { name: '查看改动' }).click()
			await expect(change).toContainText(next)
			expect(
				(await rules()).find((r) => r.sourceSessionId === member)
					?.firstChapterEdit,
			).toBeUndefined()
		},
		undefined,
		{ libraryHost: true },
	)
})
