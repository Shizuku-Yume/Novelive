import {
	copyFile,
	mkdir,
	mkdtemp,
	readFile,
	rm,
	writeFile,
} from 'node:fs/promises'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { CommandInput } from '@novelive/creator/contract'
import {
	type ElectronApplication,
	_electron as electron,
	expect,
	type Page,
	test,
} from '@playwright/test'
import {
	e2eEditedPainting,
	e2eTrialInputPrompt,
	e2eUserDescription,
	imageModel,
	runnerReferenceKeys,
} from '../fixtures/cassettes/style-library/fixture'
import { referencePng } from '../fixtures/cassettes/style-library/images'
import { skipOnboarding } from './support/profile'

const require = createRequire(
	new URL('../../apps/desktop/package.json', import.meta.url),
)

/**
 * 画风库 e2e：真实 Electron 里走「新建 → 分析三步 → 确认入库 → 手动试画」与
 * （tests/fixtures/cassettes/style-library，e2e 场景行由 author.ts 的
 * e2e 分支按生产 wire 形状录制）；磁带在运行时复制进临时目录，
 * NL_REPLAY=strict + NL_CASSETTE_DIR 指向副本，脱漏的请求 fail closed。
 *
 * 录制/回放确定性（author.ts 头部注释与 replay/index.ts 的位置钳制）：
 * 上传字节、用户描述、编辑后的生成描述都是规格里的固定常量，严格回放
 * 按键匹配请求内容；重复请求钳制到最后一行，继续分析重放的补跑请求
 * 因此永远命中同一批行。
 */

const cassetteSource = 'tests/fixtures/cassettes/style-library/cassette.jsonl'

/**
 * 离线模型配置：视觉走 openai-completions 的 `offline-style-visual-e2e`
 * （磁带 e2e 场景的视觉模型 id），图片走 seedream 协议的
 * `offline-style-image`（生产 wire 形状录制——multipart 无法回放，
 * seedream 的 JSON data-url 参考图形状才行，见 author.ts 注释）。
 */
function offlineConfiguration(): CommandInput<'config.update'> {
	const text = {
		baseUrl: 'https://relay.invalid/v1',
		apiKey: 'offline-placeholder',
		format: 'openai-completions' as const,
		compat: 'auto' as const,
		contextWindow: 100_000,
	}
	return {
		models: {
			fast: { ...text, model: 'offline-style-visual-e2e' },
			main: { ...text, model: 'offline-style-visual-e2e', inheritFast: false },
			writing: {
				...text,
				model: 'offline-style-visual-e2e',
				inheritFast: false,
			},
			visual: {
				...text,
				model: 'offline-style-visual-e2e',
				inheritFast: false,
			},
			image: {
				baseUrl: text.baseUrl,
				apiKey: text.apiKey,
				model: imageModel,
				nativeMaxEdge: 1536,
				concurrency: 1,
				retries: 0,
				quality: 'medium',
				postProcess: 'off',
				upscaleTier: 'anime',
				family: 'seedream',
			},
		},
	}
}

type Launch = {
	app: ElectronApplication
	page: Page
	root: string
}

/**
 * 启动真实 Electron：一次性 HOME/userData 全在临时目录，磁带复制进
 * 临时目录后 strict 回放。`delayMs` 灌进 NL_REPLAY_DELAY_MS——停止测试
 * 需要一个在飞窗口：每次磁带回放的字节流按行间隔 delayMs 毫秒吐出，
 * 分析在样本步停留足够久，停止能稳定落在 running 上（不定长死等：
 * 全程用 expect.poll / locator 等待，不靠固定 sleep 推断进度）。
 */
async function launchApp(
	delayMs: number,
	options: { failFirstSample?: boolean } = {},
): Promise<Launch> {
	const root = await mkdtemp(join(tmpdir(), 'novelive-style-e2e-'))
	const cassette = join(root, 'cassette')
	await mkdir(cassette, { recursive: true })
	await copyFile(cassetteSource, join(cassette, 'cassette.jsonl'))
	if (options.failFirstSample) {
		// 失败用例的磁带改造：e2e 场景按生产 wire 走 /images/generations
		// （seedream 生成端点，见 author.ts），每张样本/试画一个独立键。
		// 第一张样本（文件序第一条 generations 行）的回包换成供应商错误
		// data[0].error 形状（与真实 seedream 失败同构）——第一张样本必败、
		// 其余各行不受影响：确定性失败，不靠网络/时序运气。
		const jsonl = join(cassette, 'cassette.jsonl')
		const rows = (await readFile(jsonl, 'utf8'))
			.trim()
			.split('\n')
			.map((line) => JSON.parse(line) as Record<string, unknown>)
		const firstEdit = rows.find((row) => row.path === '/v1/images/generations')
		if (!firstEdit) throw new Error('cassette has no image generation rows')
		const errorBody = Buffer.from(
			JSON.stringify({
				data: [
					{
						error: {
							code: 'service_unavailable',
							message:
								'Upstream provider temporarily unavailable: connection reset by peer',
						},
					},
				],
			}),
		).toString('base64')
		const rewritten = rows.map((row) =>
			row.key === firstEdit.key
				? {
						...row,
						status: 200,
						headers: { 'content-type': 'application/json' },
						body: { b64: errorBody },
					}
				: row,
		)
		await writeFile(
			jsonl,
			`${rewritten.map((row) => JSON.stringify(row)).join('\n')}\n`,
		)
	}
	// cassette-files（大行外置）本磁带用不到——行都不超过 256KiB 内联上限，
	// 但复制时带上它，重录引入大行后规格不需要跟着改。
	await mkdir(join(cassette, 'cassette-files'), { recursive: true }).catch(
		() => {},
	)
	skipOnboarding(join(root, 'profile'))
	const app = await electron.launch({
		executablePath: require('electron'),
		args: ['apps/desktop', `--user-data-dir=${join(root, 'profile')}`],
		env: {
			...process.env,
			ELECTRON_RENDERER_URL: '',
			NL_REPLAY: 'strict',
			NL_CASSETTE_DIR: cassette,
			NL_REPLAY_DELAY_MS: String(delayMs),
		},
	})
	const page = await app.firstWindow()
	await expect(page.getByText('创作端已就绪')).toBeAttached()
	await page.evaluate(
		(patch) => window.novelive.call('config.update', patch).promise,
		offlineConfiguration(),
	)
	return { app, page, root }
}

/** 上传八张 runner 参考图（规格与录制共用同一组字节）到新建对话框。 */
async function writeReferenceFiles(root: string): Promise<string[]> {
	const dir = join(root, 'references')
	await mkdir(dir, { recursive: true })
	const paths: string[] = []
	for (const key of runnerReferenceKeys) {
		const file = join(dir, `${key}.png`)
		await writeFile(file, await referencePng(key, { mono: key === 'ink' }))
		paths.push(file)
	}
	return paths
}

/** 新建画风并落到详情页。返回画风 id（从详情页 URL 取）。 */
async function createStyle(
	page: Page,
	root: string,
	name: string,
): Promise<string> {
	const paths = await writeReferenceFiles(root)
	await page.getByTestId('nav-styles').click()
	await expect(page.getByTestId('style-create-open')).toBeVisible()
	await page.getByTestId('style-create-open').click()
	await expect(page.getByTestId('style-create-dialog')).toBeVisible()
	await page.getByTestId('style-name-input').fill(name)
	await page.getByTestId('style-file-input').setInputFiles(paths)
	await page.getByTestId('style-description-input').fill(e2eUserDescription)
	await page.getByTestId('style-create-submit').click()
	await expect(page).toHaveURL(/#\/styles\/[^/?]+$/, { timeout: 15_000 })
	const url = await page.evaluate(() => location.hash)
	const styleId = url.match(/#\/styles\/([^/?]+)/)?.[1]
	expect(styleId).toBeTruthy()
	return styleId as string
}

const stepIds = ['classify', 'describe', 'samples'] as const

function step(page: Page, name: (typeof stepIds)[number]) {
	return page.getByTestId(`style-step-${name}`)
}

/** 等三步全部 done：Stepper 每步的 data-state 落盘驱动，轮询到齐。 */
async function expectAllStepsDone(page: Page, timeout = 90_000) {
	for (const name of stepIds)
		await expect(step(page, name)).toHaveAttribute('data-state', 'done', {
			timeout,
		})
}

test('画风库：新建 → 分析 → 改分类 → 确认样本 → 确认入库 → 手动试画', async () => {
	test.setTimeout(300_000)
	const { app, page, root } = await launchApp(0)
	try {
		const styleId = await createStyle(page, root, '柚子社')
		await expect(page.getByTestId('style-detail')).toBeVisible()

		// 三步依次跑完：Stepper 全部 done。
		await expectAllStepsDone(page)

		// 三步全 done、样本未确认——状态即「待确认」（review），
		// 不带 spinner、绝不假「分析中」；手动试画区可见且未禁用。
		await expect(page.getByTestId('style-status')).toHaveAttribute(
			'data-status',
			'review',
			{ timeout: 15_000 },
		)
		const reviewChip = page.getByTestId('style-status')
		await expect(reviewChip).toContainText('待确认')
		await expect(reviewChip).not.toContainText('分析中')
		await expect(reviewChip.locator('svg.lucide-loader-circle')).toHaveCount(0)
		await expect(page.getByTestId('style-trial-section')).toHaveCount(0)
		await page.getByTestId('style-tab-trial').click()
		await expect(page.getByTestId('style-trial-section')).toBeVisible()
		await expect(page.getByTestId('style-trial-polish')).toBeDisabled()
		await expect(page.getByTestId('style-trial-suggest')).toBeEnabled()
		await expect(page.getByTestId('style-trial-draw')).toBeDisabled()
		await page.getByTestId('style-step-classify').click()
		await expect(page.getByTestId('style-trial-section')).toHaveCount(0)
		// 还没有确认任何样本时，「确认入库」禁用并带可见前置提示。
		const confirmBeforeSamples = page.getByTestId('style-confirm-library')
		await expect(confirmBeforeSamples).toBeVisible()
		await expect(confirmBeforeSamples).toBeDisabled()
		const confirmHint = page.getByTestId('style-confirm-hint')
		await expect(confirmHint).toBeVisible()
		await expect(confirmHint).toContainText('样本')
		// 切换到用原图（originals）模式且 0 确认样本时，「确认入库」同样禁用。
		const originalsRadio = page
			.getByTestId('style-mode-originals')
			.locator('xpath=../input[@type="radio"]')
		const samplesRadio = page
			.getByTestId('style-mode-samples')
			.locator('xpath=../input[@type="radio"]')
		await originalsRadio.click({ force: true })
		await expect(originalsRadio).toBeChecked()
		await expect(confirmBeforeSamples).toBeDisabled()
		await expect(confirmHint).toBeVisible()
		await expect(confirmHint).toContainText('样本')
		await samplesRadio.click({ force: true })
		await expect(samplesRadio).toBeChecked()
		await expect(confirmBeforeSamples).toBeDisabled()
		// 列表行同口径：回到列表，这一行是「待确认」且无 spinner。
		await page.getByTestId('nav-styles').click()
		const reviewRow = page.getByTestId(`style-row-${styleId}`)
		await expect(reviewRow).toBeVisible()
		await expect(reviewRow.getByText('待确认', { exact: true })).toBeVisible()
		await expect(reviewRow.locator('svg.lucide-loader-circle')).toHaveCount(0)
		// 回详情页继续主流程。
		await reviewRow.click()
		await expect(page.getByTestId('style-detail')).toBeVisible()
		// 分类与标签可改：heroine 是第一张上传的参考图，年龄 少女 → 成年。
		const heroineRef = page.locator('[data-testid^="style-ref-"]').first()
		await expect(heroineRef).toBeVisible()
		const tagChip = heroineRef.locator('[data-testid^="style-ref-tag-"]')
		const before = await tagChip.textContent()
		expect(before).toContain('少女')
		await tagChip.click()
		const popover = page.getByRole('dialog').last()
		await expect(popover).toBeVisible()
		const ageSelect = popover.locator('select').nth(2)
		await ageSelect.selectOption('adult')
		await expect(tagChip).toContainText('成年', { timeout: 10_000 })

		// 确认样本：样本区出现（11 张待确认），带来源标签（原图/转换/补画），一次提交。
		const sampleConfirm = page.getByTestId('style-sample-confirm')
		await expect(sampleConfirm).toBeVisible()
		const samplesSection = page.getByTestId('style-samples-section')
		const sampleCount = await samplesSection
			.locator('li[data-testid^="style-sample-"]')
			.count()
		expect(sampleCount).toBe(11)
		await expect(
			samplesSection.getByText('原图', { exact: true }).first(),
		).toBeVisible()
		await expect(
			samplesSection.getByText('转换', { exact: true }).first(),
		).toBeVisible()
		await expect(
			samplesSection.getByText('补画', { exact: true }).first(),
		).toBeVisible()
		await expect(
			samplesSection.getByText(/来自参考图 \d+/).first(),
		).toBeVisible()
		await sampleConfirm.click()
		await expect(sampleConfirm).toHaveCount(0, { timeout: 10_000 })

		// 样本确认后门槛放行（无需试画）：「确认入库」启用、提示消失。
		await expect(page.getByTestId('style-confirm-library')).toBeEnabled()
		await expect(page.getByTestId('style-confirm-hint')).toHaveCount(0)

		// 用生成样本 / 用原图切换：ⓘ 说明原图效果更好、导出只带样本。
		await expect(page.getByTestId('style-mode-samples')).toBeVisible()
		await page
			.getByTestId('style-mode-originals')
			.locator('xpath=../input[@type="radio"]')
			.click({ force: true })
		await expect(
			page
				.getByTestId('style-mode-originals')
				.locator('xpath=../input[@type="radio"]'),
		).toBeChecked()
		await expect(page.getByTestId('style-confirm-library')).toBeEnabled()
		await expect(page.getByTestId('style-confirm-hint')).toHaveCount(0)
		await page
			.getByRole('button', { name: /关于样本与原图|样本与原图/ })
			.click()
		await expect(
			page.getByRole('tooltip').getByText(/原图效果更好/),
		).toBeVisible()
		await expect(
			page.getByRole('tooltip').getByText(/只带生成样本/),
		).toBeVisible()
		await page.keyboard.press('Escape')
		await page
			.getByTestId('style-mode-samples')
			.locator('xpath=../input[@type="radio"]')
			.click({ force: true })

		// 不试画直接确认入库：状态 ready。
		await page.getByTestId('style-confirm-library').click()
		await expect(page.getByTestId('style-status')).toHaveAttribute(
			'data-status',
			'ready',
			{ timeout: 10_000 },
		)

		// 两栏描述：「画法」编辑失焦保存。
		const generated = page.getByTestId('style-generated-description')
		await expect(generated).toBeVisible()
		const painting = generated.getByLabel('画法', { exact: true })
		const avoid = generated.getByLabel('不要', { exact: true })
		await expect(avoid).toHaveValue(/不要厚涂笔触/)
		await painting.fill(e2eEditedPainting)
		await painting.blur()
		await expect
			.poll(async () => {
				const res = (await page.evaluate(
					() => window.novelive.call('styleLibrary.list', {}).promise,
				)) as { styles: { id: string; generatedDescription: string }[] }
				return (
					res.styles.find((entry) => entry.id === styleId)
						?.generatedDescription ?? ''
				)
			})
			.toContain(e2eEditedPainting)
		await page.getByTestId('style-tab-trial').click()
		const promptBox = page.getByTestId('style-trial-prompt')
		await promptBox.fill(e2eTrialInputPrompt)
		await expect(page.getByTestId('style-trial-polish')).toBeEnabled()
		await page.getByTestId('style-trial-polish').click()
		await expect(promptBox).toHaveValue(/藏青色立领学院制服/, {
			timeout: 15_000,
		})
		await page.getByTestId('style-trial-draw').click()
		const trialHistory = page.getByTestId('style-trial-history')
		await expect(trialHistory).toBeVisible({ timeout: 60_000 })
		await expect(
			trialHistory.locator('li[data-testid^="style-trial-item-"]'),
		).toHaveCount(1)

		// 点开试画大图预览 Modal 再关闭，确认大图预览可用。
		await trialHistory
			.locator('li[data-testid^="style-trial-item-"]')
			.first()
			.getByRole('button', { name: '放大预览' })
			.first()
			.click()
		await expect(page.getByTestId('style-image-preview')).toBeVisible()
		await page.keyboard.press('Escape')
		await expect(page.getByTestId('style-image-preview')).toHaveCount(0)
		await page.getByTestId('style-trial-suggest').click()
		await expect(promptBox).toHaveValue(/低马尾的少年/, {
			timeout: 15_000,
		})
		await page.getByTestId('style-trial-draw').click()
		await expect(
			trialHistory.locator('li[data-testid^="style-trial-item-"]'),
		).toHaveCount(2, { timeout: 60_000 })

		// 删除最新一条试画记录，剩余 1 条。
		await trialHistory
			.locator('button[data-testid^="style-trial-delete-"]')
			.first()
			.click()
		await expect(
			trialHistory.locator('li[data-testid^="style-trial-item-"]'),
		).toHaveCount(1, { timeout: 10_000 })

		await page.getByTestId('nav-styles').click()
		const row = page.getByTestId(`style-row-${styleId}`)
		await expect(row).toBeVisible()
		await expect(row.getByTestId('style-row-name')).toHaveText('柚子社')
		await expect(row.getByText('可用', { exact: true })).toBeVisible()
	} finally {
		await app.close().catch(() => {})
		await rm(root, { recursive: true, force: true })
	}
})

test('画风库：中途停止后继续只补没完成的步骤', async () => {
	test.setTimeout(300_000)
	// 每次回放行间隔 150ms：样本步 10 张图、响应分行吐出，分析在样本步
	// 停留数秒——停止稳定落在 running 上，窗口足够宽。
	const { app, page, root } = await launchApp(150)
	try {
		await createStyle(page, root, '停止继续')
		await expect(page.getByTestId('style-detail')).toBeVisible()

		// 等样本步进入 running：running 态只经 styleLibrary.progress 事件
		// 浮到 DOM（store 读侧把 running 回落 pending，IPC 快照永无 running），
		// 所以必须断 DOM 的 data-state。150ms/行下样本步 10 张图撑开数秒窗口。
		await expect(step(page, 'samples')).toHaveAttribute(
			'data-state',
			'running',
			{ timeout: 90_000 },
		)
		await expect(step(page, 'classify')).toHaveAttribute('data-state', 'done')
		await expect(step(page, 'describe')).toHaveAttribute('data-state', 'done')
		// 分析进行中：试画区禁用并提示原因。
		await expect(page.getByTestId('style-trial-disabled-reason')).toBeVisible()
		await expect(page.getByTestId('style-trial-suggest')).toBeDisabled()

		// 停止：中断的样本步落回 pending（不是 failed）。
		// 「停止」在页头 ⋯ 菜单里（菜单项只在展开后渲染），先开菜单再点。
		await page
			.getByRole('button', { name: /更多操作|more actions/i })
			.first()
			.click()
		await page.getByTestId('style-stop').click()
		await expect(step(page, 'samples')).toHaveAttribute(
			'data-state',
			'pending',
			{ timeout: 10_000 },
		)
		await expect(step(page, 'samples')).not.toHaveAttribute(
			'data-state',
			'failed',
		)
		// 停止后出现「继续分析」。
		const continueButton = page.getByTestId('style-continue')
		await expect(continueButton).toBeVisible()

		// 继续：只补没完成的步骤——样本跑完，分类/描述不重新进 running。
		await continueButton.click()
		await expect(step(page, 'samples')).toHaveAttribute(
			'data-state',
			'running',
			{ timeout: 30_000 },
		)
		await expect(step(page, 'classify')).toHaveAttribute('data-state', 'done')
		await expect(step(page, 'describe')).toHaveAttribute('data-state', 'done')
		await expectAllStepsDone(page)
	} finally {
		await app.close().catch(() => {})
		await rm(root, { recursive: true, force: true })
	}
})

test('画风库：出图失败——横幅只给中文摘要，原始细节收进 Details 且无内部路径', async () => {
	test.setTimeout(300_000)
	const { app, page, root } = await launchApp(0, { failFirstSample: true })
	try {
		// 磁带已把第一张样本请求的回包换成供应商错误（见 launchApp）——
		// 分类/描述走磁带照常 done，样本步第一张出图即失败：
		// samples 步 failed，状态 needs_attention。确定性失败，不等网络错误。
		await createStyle(page, root, '失败画风')
		await expect(page.getByTestId('style-detail')).toBeVisible()

		// 样本步 failed 落定；分类/描述保持 done（只补没完成的部分语义）。
		await expect(step(page, 'samples')).toHaveAttribute(
			'data-state',
			'failed',
			{ timeout: 120_000 },
		)
		await expect(step(page, 'classify')).toHaveAttribute('data-state', 'done')
		await expect(step(page, 'describe')).toHaveAttribute('data-state', 'done')
		await expect(page.getByTestId('style-status')).toHaveAttribute(
			'data-status',
			'needs_attention',
		)

		// D-06：横幅文本是简短中文摘要——「生成样本「…」失败，点重试…」形状，
		// 绝不出现内部存储路径（originals/<sha256>.png）、文件名后缀或
		// 底层英文 provider 原文（ECONNREFUSED/connection refused 等）。
		// Banner 是 CSS-module 类，按结构锚：含「重试这一步」按钮的容器。
		const retryButton = page.getByTestId('style-retry')
		const banner = page.locator('div', { has: retryButton }).last()
		await expect(retryButton).toBeVisible()
		await expect(banner).toBeVisible()
		const bannerText = (await banner.textContent()) ?? ''
		expect(bannerText).toContain('失败')
		expect(bannerText).not.toContain('originals/')
		expect(bannerText).not.toMatch(/\.png|\.webp/)
		expect(bannerText).not.toMatch(/ECONNREFUSED|refused|fetch failed/i)
		// 整页（Details 折叠之外）都不该有内部路径——折叠默认收起，
		// 但即使内容已在 DOM 里也不允许 originals/ 出现（契约：details 按
		// 单元中文名/上传序号指代，路径在任何一层都不渲染）。
		const detailText =
			(await page.getByTestId('style-detail').textContent()) ?? ''
		expect(detailText).not.toContain('originals/')

		// Details 折叠：摘要行为「查看失败细节」，点开是逐条结构化细节——
		// 出图单元按中文单元名（样本·…）指代，每条都不带内部路径。
		const toggle = page.getByTestId('style-failure-details')
		await expect(toggle).toBeVisible()
		await toggle.click()
		await expect(toggle).toHaveAttribute('aria-expanded', 'true')
		const expanded = page.getByTestId('style-failure-detail-list').locator('li')
		await expect(expanded.first()).toBeVisible()
		const rows = await expanded.allTextContents()
		expect(rows.length).toBeGreaterThan(0)
		for (const row of rows) {
			expect(row).toContain('样本·')
			expect(row).not.toContain('originals/')
		}
	} finally {
		await app.close().catch(() => {})
		await rm(root, { recursive: true, force: true })
	}
})
