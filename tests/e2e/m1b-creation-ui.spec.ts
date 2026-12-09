import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
	_electron as electron,
	expect,
	type Page,
	test,
} from '@playwright/test'
import sharp from 'sharp'
import {
	candidateColors,
	installProjection,
	workId,
} from '../fixtures/creation-ui/projection'
import { skipOnboarding } from './support/profile'

const require = createRequire(
	new URL('../../apps/desktop/package.json', import.meta.url),
)

async function launch(profile: string) {
	skipOnboarding(profile)
	const app = await electron.launch({
		executablePath: require('electron'),
		args: ['apps/desktop', `--user-data-dir=${profile}`],
		env: { ...process.env, ELECTRON_RENDERER_URL: '', NL_REPLAY: 'strict' },
	})
	const page = await app.firstWindow()
	await expect(page.getByText('创作端已就绪')).toBeAttached()
	return { app, page }
}

async function capture(page: Page, name: string) {
	const evidence = process.env.NL_CREATION_UI_EVIDENCE
	if (evidence)
		await page.screenshot({
			path: join(evidence, `07-${name}.jpg`),
			type: 'jpeg',
			quality: 75,
		})
}

test('M1b creation surfaces show the two gates, blocked chapters and live records', async () => {
	const profile = await mkdtemp(join(tmpdir(), 'novelive-creation-ui-'))
	try {
		const cache = join(profile, 'cache', 'creation-ui')
		await mkdir(cache, { recursive: true })
		await Promise.all(
			['visual', 'portrait', 'reference'].flatMap((prefix) =>
				candidateColors.map((background, index) =>
					sharp({
						create: {
							width: prefix === 'portrait' ? 80 : 160,
							height: prefix === 'portrait' ? 120 : 90,
							channels: 3,
							background,
						},
					})
						.png()
						.toFile(join(cache, `${prefix}-${index + 1}.png`)),
				),
			),
		)
		const { app, page } = await launch(profile)
		try {
			const fixture = await installProjection(app)
			await page.evaluate((id) => {
				location.hash = `#/work/${id}`
			}, workId)
			await expect(
				page.getByRole('heading', { level: 2, name: '白塔来信' }),
			).toBeVisible()
			await expect(
				page.getByRole('navigation', { name: '作品导航' }).getByRole('link'),
			).toHaveText(['概览', '游玩', '制作', '编辑', '设定集'])
			// 视觉设定工作台（task 06）：确认点 1 的三选一被卡片定稿取代。
			// 抠图不可用的横幅随死契约字段 mattingUnavailable 一并删除（fx-ui 修订）——
			// 抠不出透明底的候选按技术失败计入批次失败数，工作台不再有这条横幅。
			await page.getByRole('link', { name: '视觉设定' }).click()
			// 画风卡已定稿（投影），角色卡是草稿。工作台一次一张卡——候选组
			// 在角色卡里：左栏选中守塔人（rail item 的卡 id 投影为 keeper），
			// 中区渲染旧外套组的三张候选（组的 aria-label 是造型名）。
			await page.getByTestId('visual-rail-item-keeper').click()
			const group = page.getByRole('group', { name: '旧外套' })
			// 候选网格是三张方案图（「在这张基础上改」区还有一张基底缩略图，
			// 不是候选）——按候选网格自己的作用域数。
			const candidatesGrid = group.locator(
				'[data-testid^="candidate-coat-"] img',
			)
			await expect(candidatesGrid).toHaveCount(3)
			await expect
				.poll(() =>
					candidatesGrid.evaluateAll((images) =>
						images.every(
							(image) =>
								image instanceof HTMLImageElement &&
								image.complete &&
								image.naturalWidth > 0,
						),
					),
				)
				.toBe(true)
			await capture(page, 'visual-confirmation')
			// 定稿角色卡：投影在 firstChapterReady 成立时切到制作中。触发开工的
			// 这次定稿弹出去留确认（规格：提示不是闸门）——对话框里的
			// 「去制作页」（start-confirm-ok）与开工后页头计数行的链接同名，
			// 按 testid 点对话框里那个。
			await page.getByRole('button', { name: '定稿', exact: true }).click()
			await page.getByTestId('start-confirm-ok').click()
			expect(await fixture.calls('production.finalizeCard')).toEqual([
				{ workId, cardId: 'keeper' },
			])
			await expect(
				page.getByRole('heading', { level: 1, name: '制作', exact: true }),
			).toBeVisible()
			await expect(page.getByText('写剧本', { exact: true })).toBeVisible()
			await fixture.publish('first')
			await page.getByRole('link', { name: '确认第一章' }).click()
			await expect(
				page.getByText('第 1 章 · 灯塔 · 2 个场景', { exact: false }),
			).toBeVisible()
			const scene = page.getByRole('region', { name: '灯塔', exact: true })
			await expect(scene).toContainText('灯塔的第一句。')
			await expect(
				page.getByRole('link', { name: '试玩第一章' }),
			).toHaveAttribute('href', `#/work/${workId}/play`)
			expect(await fixture.calls('production.continue')).toEqual([])
			await capture(page, 'first-confirmation')
			await page.getByRole('button', { name: '继续制作' }).click()
			const failed = page.getByRole('listitem', { name: '潮汐' })
			await expect(failed).toContainText('无法连接模型服务，请检查网络后重试。')
			await expect(
				page.getByRole('region', { name: '制作状态' }),
			).toContainText('待确认')
			await expect(page.getByRole('button', { name: '继续制作' })).toHaveCount(
				0,
			)
			// 章节行的「运行记录」是深链：打开运行记录页并选中该章的
			// 最近一次执行，写剧本步的条目带网络错误摘录与需要处理的状态。
			await failed.hover()
			await failed.getByRole('button', { name: '更多' }).click()
			await page.getByRole('menuitem', { name: '运行记录' }).click()
			// ?chapter=two 重定向（replace）到该章最近一次执行的 ?run= 深链
			await expect(page).toHaveURL(
				new RegExp(`/work/${workId}/runs\\?run=chapter`),
			)
			await expect(
				page.getByRole('heading', { name: /第 2 章 · 潮汐 · 第 1 次制作/ }),
			).toBeVisible()
			// 写剧本步是需要处理的步骤，默认展开：条目带需要处理的状态，尚未完成
			const writeStep = page.getByRole('button', {
				name: '写剧本',
				expanded: true,
			})
			await expect(writeStep).toBeVisible()
			const writeItemRow = page.getByRole('button', {
				name: /第 2 章.*需要处理/,
			})
			await expect(writeItemRow.first()).toBeVisible()
			// 条目抽屉里能看到人性化错误与折叠在「技术详情」里的原始网络错误
			const inspector = page.getByRole('dialog', { name: '第 2 章' })
			await writeItemRow.first().click()
			await expect(inspector).toBeVisible()
			await expect(inspector.getByText('需要处理').first()).toBeVisible()
			await inspector.getByText('技术详情', { exact: true }).click()
			await expect(
				inspector.getByText('[network] Model connection interrupted').first(),
			).toBeVisible()
			await capture(page, 'production-records')
			await page.keyboard.press('Escape')
			await expect(inspector).toHaveCount(0)
			// 回到制作页重试：重试后运行记录页（实时刷新）的写剧本条目翻成进行中。
			await page.evaluate((id) => {
				location.hash = `#/work/${id}/production`
			}, workId)
			await page
				.getByRole('listitem', { name: '潮汐' })
				.getByRole('button', { name: '重试' })
				.click()
			expect(await fixture.calls('production.retryChapter')).toEqual([
				{ workId, chapterId: 'two' },
			])
			await expect(failed).toContainText('出图')
			await failed.hover()
			await failed.getByRole('button', { name: '更多' }).click()
			await page.getByRole('menuitem', { name: '运行记录' }).click()
			// 条目行的状态 Chip 翻成进行中（实时刷新）
			await expect(
				page.getByRole('button', { name: /第 2 章.*进行中/ }),
			).toBeVisible()
			// 停止 / 继续按钮在制作页头部：回到制作页再走停止流程。
			await page.evaluate((id) => {
				location.hash = `#/work/${id}/production`
			}, workId)
			await page.getByRole('button', { name: '立即停止' }).click()
			await page
				.getByRole('dialog')
				.getByRole('button', { name: '立即停止' })
				.click()
			await expect(
				page.getByRole('region', { name: '制作状态' }),
			).toContainText('已停止')
			await page.getByRole('button', { name: '继续制作' }).click()
			await expect(failed).toContainText('出图')
			await fixture.publish('finished')
			await expect(failed).toContainText('已发布')
			await expect(
				page.getByRole('region', { name: '制作状态' }),
			).toContainText('已发布 2 / 2 章')
			await failed.hover()
			await page.evaluate(async (id) => {
				const position = {
					chapterId: 'two',
					sceneId: 'aaaabbbb',
					sentenceId: '0001',
				}
				await window.novelive.host.progress?.save(id, {
					mainline: position,
					saves: [],
					read: [position],
				})
			}, workId)
			await failed.getByRole('link', { name: '游玩', exact: true }).click()
			await expect(page).toHaveURL(
				new RegExp(`/work/${workId}/play\\?chapter=two$`),
			)
			await expect
				.poll(() => fixture.calls('production.playerChapter'))
				.toContainEqual({
					workId,
					chapterId: 'two',
				})
			await expect(page.locator('.nl-text-display')).toHaveText(
				'潮汐的第一句。',
			)
			await page.locator('.nl-player').click()
			await page.locator('.nl-player').click()
			await expect(page.locator('.nl-text-display')).toHaveText(
				'潮汐的下一句。',
			)
			await expect
				.poll(async () =>
					page.evaluate(
						async (id) => (await window.novelive.host.progress?.load(id))?.read,
						workId,
					),
				)
				.toContainEqual({
					chapterId: 'two',
					sceneId: 'aaaabbbb',
					sentenceId: '0002',
				})
			expect(
				await page.evaluate(
					async (id) =>
						(await window.novelive.host.progress?.load(id))?.mainline,
					workId,
				),
			).toEqual({ chapterId: 'two', sceneId: 'aaaabbbb', sentenceId: '0001' })
		} finally {
			await app.close()
		}
	} finally {
		await rm(profile, { recursive: true, force: true })
	}
})

test('M1b creation surfaces persist role models and writer presets through the creator', async () => {
	const profile = await mkdtemp(join(tmpdir(), 'novelive-creation-settings-'))
	try {
		const { app, page } = await launch(profile)
		try {
			await page.evaluate(async () => {
				await window.novelive.call('config.update', {
					providers: [
						{
							id: 'p-test',
							name: '测试供应商',
							format: 'openai-completions',
							compat: 'auto',
							baseUrl: 'https://relay.invalid/v1',
							apiKey: 'sk-test-placeholder',
							models: [
								{
									id: 'm-writer',
									name: 'test-writer-model',
									kind: 'text',
									contextWindow: 128_000,
									vision: false,
								},
							],
						},
					],
				}).promise
			})
			await page.getByRole('link', { name: '设置' }).click()
			await page.getByRole('link', { name: /模型配置/ }).click()
			await page.getByRole('tab', { name: '模型角色' }).click()
			await page.getByRole('button', { name: '细分生产角色' }).click()
			const roles = page.getByRole('region', { name: '角色模型配置' })
			await expect(roles.getByRole('combobox')).toHaveCount(10)
			await expect(
				roles.getByRole('combobox', { name: 'EPUB 插图筛选' }),
			).toHaveValue('')
			const writer = roles.getByRole('combobox', { name: '写手模型' })
			await expect(writer).toHaveValue('')
			await writer.selectOption('p-test::m-writer')
			await expect(writer).toHaveValue('p-test::m-writer')
			await page
				.getByRole('link', { name: '设置', exact: true })
				.first()
				.click()
			const advanced = page.getByRole('button', { name: '高级设置' })
			await advanced.click()
			const presets = page.getByRole('region', { name: '写手预设' })
			await presets.getByRole('button', { name: '新建预设' }).click()
			const editor = page.getByRole('form', { name: '编辑写手预设' })
			await editor.getByLabel('预设名称').fill('灯塔文风')
			await editor.getByLabel('文风说明').fill('短句，克制留白。')
			await expect(editor.getByLabel('温度')).toHaveCount(0)
			await expect(editor.getByLabel('Top-P')).toHaveCount(0)
			await expect(editor.getByLabel('最大输出')).toHaveCount(0)
			await editor.getByRole('button', { name: '添加替换规则' }).click()
			await editor.getByLabel('查找 1').fill('……')
			await editor.getByLabel('替换为 1').fill('…')
			await editor.getByLabel('选择正则 JSON 文件').setInputFiles({
				name: 'st-regex.json',
				mimeType: 'application/json',
				buffer: Buffer.from(
					JSON.stringify([
						{
							scriptName: '清理思考标签',
							findRegex: '/<think>[\\s\\S]*?<\\/think>/gi',
							replaceString: '',
							placement: [2],
							disabled: false,
							markdownOnly: true,
							promptOnly: false,
						},
						{
							scriptName: '上下文规则应跳过',
							findRegex: '/ctx/g',
							replaceString: '',
							placement: [2],
							disabled: false,
							markdownOnly: false,
							promptOnly: true,
						},
					]),
				),
			})
			await expect(editor.getByLabel('规则名称 2')).toHaveValue('清理思考标签')
			await expect(editor.getByLabel('查找 2')).toHaveValue(
				'<think>[\\s\\S]*?<\\/think>',
			)
			await expect(editor.getByLabel('正则标志 2')).toHaveValue('gi')
			await editor.getByRole('button', { name: '保存预设' }).click()
			await presets.getByRole('button', { name: '设为默认' }).click()
			await expect(presets).toContainText('灯塔文风全局默认')

			await page.reload()
			await advanced.click()
			await expect(presets).toContainText('灯塔文风全局默认')
			await presets
				.getByText('灯塔文风', { exact: true })
				.locator('..')
				.getByRole('button', { name: '编辑' })
				.click()
			await expect(editor.getByLabel('文风说明')).toHaveValue(
				'短句，克制留白。',
			)
			await expect(editor.getByLabel('替换为 1')).toHaveValue('…')
			await expect(editor.getByLabel('查找 1')).toHaveValue('……')
			await expect(editor.getByLabel('规则名称 2')).toHaveValue('清理思考标签')
			await expect(editor.getByLabel('正则标志 2')).toHaveValue('gi')
			await editor.getByRole('button', { name: '取消' }).click()
			await presets
				.getByText('写手预设', { exact: true })
				.scrollIntoViewIfNeeded()
			await capture(page, 'advanced-settings')

			await page.getByRole('link', { name: /模型配置/ }).click()
			await page.getByRole('tab', { name: '模型角色' }).click()
			await page.getByRole('button', { name: '细分生产角色' }).click()
			await expect(
				page
					.getByRole('region', { name: '角色模型配置' })
					.getByRole('combobox', { name: '写手模型' }),
			).toHaveValue('p-test::m-writer')
		} finally {
			await app.close()
		}
	} finally {
		await rm(profile, { recursive: true, force: true })
	}
})
