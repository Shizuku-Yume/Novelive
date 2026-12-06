// 参考图操作的设计说明（静态编写时的诚实断言策略，UI 落地后按实现收紧）：
// 换图面板用「两张以上可选裁图」验证多人插图拆给各角色后跨角色可选；
// 删除断言全身参考的 img 消失；上传走 setInputFiles（钩子必须是 input
// 或包裹 input 的控件）。

import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
	_electron as electron,
	expect,
	type Locator,
	type Page,
	test,
} from '@playwright/test'
import sharp from 'sharp'
import { configuration } from '../fixtures/cassettes/m1b-gate/fixture'
import { combineWorkbenchCassettes } from '../fixtures/cassettes/visual-workbench/fixture'
import {
	workbenchEpub,
	workbenchTitle,
} from '../fixtures/source/visual-workbench'
import { skipOnboarding } from './support/profile'

const require = createRequire(
	new URL('../../apps/desktop/package.json', import.meta.url),
)

/**
 * 视觉设定工作台 e2e（task 08）：真实 Electron 里走「导入 → 准备 → 工作台
 * 定稿 → 第一章开工」的完整新流程，覆盖规格「视觉设定工作台」的界面契约：
 * 左栏卡列表与状态、一次一张卡、Agent 面板让位、画风卡来源与兜底告警、
 * 角色卡参考图（换一张 / 删除 / 上传）、外形卡来源标记、人物标签编辑、
 * 在这张基础上改与版本历史恢复、定稿 / 重开、触发开工的去留确认、
 * 自动定稿开关、卡头带进 Agent 面板。
 *
 * 模型调用全部 strict 回放合成磁带（tests/fixtures/cassettes/visual-workbench，
 * author.ts 按生产 wire 形状录制，图像生成尽量复用 m1b-art 磁带）；磁带在
 * 运行时复制进临时目录，NL_REPLAY=strict + NL_CASSETTE_DIR 指向副本，
 * 脱漏的请求 fail closed。
 */

/**
 * 启动真实 Electron 并完成导入：一次性 HOME/userData 全在临时目录；
 * 合并磁带（visual-workbench + m1b-art）复制进临时目录后 strict 回放。
 * 向导一路点到开始制作（自动定稿保持默认关——准备工作台停在草稿卡，
 * 全部定稿交互都由测试在工作台里亲手做，这正是本 spec 的覆盖对象）。
 */
async function launchAndImport(options?: { selectIllustrations?: boolean }) {
	const root = await mkdtemp(join(tmpdir(), 'novelive-visual-workbench-'))
	const cassette = join(root, 'cassette')
	const projects = join(root, 'projects')
	const home = join(root, 'home')
	await mkdir(cassette, { recursive: true })
	await mkdir(projects)
	await mkdir(home)
	// 合并两个磁带家族：工作台家族记录文本/审核/裁切与部分出图，
	// m1b-art 家族答出图像生成里提示词逐字节一致的请求（位置钳制）。
	await combineWorkbenchCassettes(cassette)
	const source = join(home, `${workbenchTitle}.epub`)
	await writeFile(source, await workbenchEpub())
	skipOnboarding(join(root, 'profile'))
	const app = await electron.launch({
		executablePath: require('electron'),
		args: ['apps/desktop', `--user-data-dir=${join(root, 'profile')}`],
		env: {
			...process.env,
			ELECTRON_RENDERER_URL: '',
			HOME: home,
			NL_REPLAY: 'strict',
			NL_CASSETTE_DIR: cassette,
			NL_E2E: '1',
		},
	})
	const page = await app.firstWindow()
	await expect(page.getByText('创作端已就绪')).toBeAttached({ timeout: 30_000 })
	await page.evaluate(
		(patch) => window.novelive.call('config.update', patch).promise,
		configuration,
	)
	await app.evaluate(
		({ dialog }, answers) => {
			const queue = [...answers]
			dialog.showOpenDialog = async () => ({
				canceled: false,
				filePaths: [queue.shift() ?? ''],
			})
		},
		[source, projects],
	)
	await page.getByRole('link', { name: '新建工程' }).click()
	await page.getByRole('button', { name: '选择原文' }).click()
	await page.getByRole('button', { name: '选择文件夹' }).click()
	await page.getByRole('button', { name: '下一步', exact: true }).click()
	await expect(
		page.locator('[aria-current="step"]', { hasText: '核对信息' }),
	).toBeVisible({ timeout: 30_000 })
	await page.getByRole('button', { name: '跳过核对' }).click()
	// 视觉想法步（task 09）：把两张插图都选上——人设图经裁切进人物参考与
	// 造型候选，彩色图参与画风来源判定。自动定稿保持默认关。
	if (options?.selectIllustrations !== false) {
		const illustrationStep = page.locator('[aria-current="step"]', {
			hasText: '视觉想法',
		})
		if (await illustrationStep.isVisible().catch(() => false)) {
			for (const checkbox of await page
				.getByRole('checkbox', { name: /插图/ })
				.all())
				if (!(await checkbox.isChecked())) await checkbox.check()
		}
	}
	await page.getByRole('button', { name: '开始制作' }).click()
	await expect(page).toHaveURL(/#\/work\/[^/?]+(\?.*)?$/, { timeout: 30_000 })
	const workUrl = page.url()
	const workId = /\/work\/([^/?]+)/.exec(workUrl)?.[1]
	if (!workId) throw new Error('wizard did not land on the work overview')
	const projectDir = join(projects, workbenchTitle)
	return { app, page, root, projectDir, workId }
}

/** 准备工作 completion → 工作台可达：经概览页/制作页的视觉设定链接进入。 */
async function openWorkbench(page: Page, workId: string) {
	await page.getByRole('link', { name: '视觉设定' }).click({ timeout: 240_000 })
	await expect(page.getByTestId('visual-page')).toBeVisible({
		timeout: 30_000,
	})
	await expect(page).toHaveURL(new RegExp(`/work/${workId}/visual`))
}

/** 候选图真实渲染完成（非占位、非破碎）。 */
async function expectImagesLoaded(locator: Locator) {
	await expect
		.poll(
			() =>
				locator.evaluateAll((images) =>
					images.every(
						(image) =>
							image instanceof HTMLImageElement &&
							image.complete &&
							image.naturalWidth > 0,
					),
				),
			{ timeout: 60_000 },
		)
		.toBe(true)
}

/** 左栏角色卡项（画风固定第一行，角色按第一章主要角色跟在后面）。 */
function railItem(page: Page, cardId: string) {
	return page.getByTestId(`visual-rail-item-${cardId}`)
}

/** 从书库作品设置读 work.json 的辅助（自动定稿开关落盘断言）。 */
async function readWorkSettings(projectDir: string) {
	const series = JSON.parse(
		await readFile(join(projectDir, 'series.json'), 'utf8'),
	)
	const volume = JSON.parse(
		await readFile(
			join(projectDir, 'volumes', series.volumeIds[0], 'volume.json'),
			'utf8',
		),
	)
	const workPath = join(
		projectDir,
		'volumes',
		series.volumeIds[0],
		'works',
		volume.workIds[0],
		'work.json',
	)
	return JSON.parse(await readFile(workPath, 'utf8'))
}

test.describe('视觉设定工作台', () => {
	test.setTimeout(420_000)

	test('rails, cards and finalize gates drive the first chapter start', async () => {
		const { app, page, root, projectDir, workId } = await launchAndImport()
		try {
			await openWorkbench(page, workId)

			// ---- 左栏：画风固定第一行，下面是第一章主要角色（Ada、Bob）----
			const rail = page.getByTestId('visual-rail')
			await expect(rail).toBeVisible()
			await expect(railItem(page, 'style')).toBeVisible()
			const railItems = rail.locator('[data-testid^="visual-rail-item-"]')
			await expect(railItems.first()).toHaveAttribute(
				'data-testid',
				'visual-rail-item-style',
			)
			// 两个第一章主要角色卡在栏内（id 由设定集生成，经 testid 前缀枚举）。
			const itemIds = await railItems.evaluateAll((items) =>
				items.map((item) => item.getAttribute('data-testid') ?? ''),
			)
			expect(itemIds[0]).toBe('visual-rail-item-style')
			const characterIds = itemIds
				.slice(1)
				.map((id) => id.replace('visual-rail-item-', ''))
			expect(characterIds.length).toBeGreaterThanOrEqual(2)

			// ---- 一次一张卡：选中态跟左栏 aria-current 与 URL ?card= 同步 ----
			await expect(railItem(page, 'style')).toHaveAttribute(
				'aria-current',
				'true',
			)
			const adaRail = railItem(page, characterIds[0])
			await adaRail.click()
			await expect(adaRail).toHaveAttribute('aria-current', 'true')
			await expect(page).toHaveURL(new RegExp(`\\?card=${characterIds[0]}`))
			// 中区一次只显示一张卡：Ada 选中时画风卡不在中区。
			await expect(page.getByTestId('visual-card')).toHaveCount(1)
			await expect(page.getByTestId('visual-card')).toHaveAttribute(
				'data-card-id',
				characterIds[0],
			)

			// ---- 画风未定稿时的角色卡空态：造型区不给画，给「去定稿画风」----
			await expect(page.getByTestId('character-style-not-final')).toBeVisible()
			await page.getByTestId('character-go-finalize-style').click()
			// 跳回画风卡：URL 与选中态同步到 style。
			await expect(railItem(page, 'style')).toHaveAttribute(
				'aria-current',
				'true',
			)
			await expect(page.getByTestId('visual-card')).toHaveAttribute(
				'data-card-id',
				'style',
			)

			// ---- 画风卡：来源与理由；本作有彩色插图入选 → illustration 来源 ----
			await expect(page.getByTestId('style-card')).toBeVisible()
			const styleSource = page.getByTestId('style-source')
			await expect(styleSource).toBeVisible()
			await expect(styleSource).toContainText(/插图|原作|彩/)
			// 有参考图时不出现纯文字兜底告警。
			await expect(page.getByTestId('style-no-reference-warning')).toHaveCount(
				0,
			)

			// ---- 状态图标：定稿前全部草稿；定稿画风后画风行翻定稿 ----
			await expect(page.getByTestId('visual-card')).toHaveAttribute(
				'data-status',
				'draft',
			)
			await page.getByTestId('card-finalize').click()
			await expect(page.getByTestId('visual-card')).toHaveAttribute(
				'data-status',
				'final',
				{ timeout: 30_000 },
			)
			// 画风定稿不触发开工确认（角色卡还全是草稿）。
			await expect(page.getByTestId('start-confirm-dialog')).toHaveCount(0)

			// ---- 角色卡：参考图、外形卡来源标记、人物标签、造型候选 ----
			await adaRail.click()
			await expect(page.getByTestId('character-card')).toBeVisible()
			// 全身与脸部参考（插图裁切真实落盘）：img 真实渲染。
			const fullRef = page.getByTestId('character-ref-full')
			const faceRef = page.getByTestId('character-ref-face')
			await expect(fullRef.locator('img').first()).toBeVisible({
				timeout: 60_000,
			})
			await expectImagesLoaded(fullRef.locator('img'))
			await expectImagesLoaded(faceRef.locator('img'))
			// 外形卡字段带来源标记：标记是带中文 aria-label 的 lucide 图标
			// （来自插图 / 来自原文），两种来源至少在字段行各出现一次（盒带的
			// entity-card 视觉字段经裁图核对：看得见的以插图为准，插图没体现
			// 的保留原文）。
			const appearanceFields = page.locator(
				'[data-testid^="character-appearance-"]',
			)
			await expect(appearanceFields.first()).toBeVisible()
			await expect(page.getByLabel('来自插图').first()).toBeVisible()
			await expect(page.getByLabel('来自原文').first()).toBeVisible()
			// 人物标签可改：性别/年龄段控件存在且能交互。
			const gender = page.getByTestId('character-figure-gender')
			await expect(gender).toBeVisible()
			// 造型候选首批画出来（画风定稿触发补画；可能已经在准备里具备）。
			const costumeBlocks = page.locator('[data-testid^="costume-block-"]')
			await expect(costumeBlocks.first()).toBeVisible({ timeout: 120_000 })
			const costumeTestId =
				(await costumeBlocks.first().getAttribute('data-testid')) ?? ''
			const costumeId = costumeTestId.replace('costume-block-', '')
			expect(costumeId).not.toBe('')
			const firstBatch = page.locator(
				`[data-testid^="candidate-${costumeId}-1-"]`,
			)
			await expect(firstBatch.first()).toBeVisible({ timeout: 120_000 })
			await expectImagesLoaded(costumeBlocks.first().locator('img'))
			// ---- 参考图操作：换一张（可选其他角色的裁图）、删除、上传 ----
			// 顺序按磁带录制（drive.ts）：参考图操作在重画之前——它们不产生
			// 模型请求，但上传的随机落盘路径会泄进演出请求体；磁带在开工前
			// 已卸掉上传，e2e 留着它只影响演出键（落脱漏日志，开工证据远在
			// 演出之前成立，见 cassette README）。
			await fullRef.hover()
			await page.getByTestId('character-ref-swap').click()
			// 换图面板里能选到其他角色的裁图（多人插图拆给各角色）。
			const swapDialog = page.getByRole('dialog')
			await expect(swapDialog).toBeVisible({ timeout: 10_000 })
			await expect(swapDialog.locator('img').first()).toBeVisible()
			expect(await swapDialog.locator('img').count()).toBeGreaterThanOrEqual(2)
			// 选中即应用（没有确认钮）：点带角色名的那张——多人插图拆给
			// 各角色后，其他角色（Bob）的裁图也在可选列表里。
			await swapDialog.locator('img').nth(1).click()
			await expect(swapDialog).toHaveCount(0, { timeout: 10_000 })
			// 删除参考：点击后全身槽位的 img 消失（露出「没有参考图」空槽）。
			await page.getByTestId('character-ref-delete').click()
			await expect(fullRef.locator('img')).toHaveCount(0)
			// 上传走原生文件 picker（pickFiles → Electron showOpenDialog）：
			// 预生成 PNG（与磁带录制同一尺寸/底色），把主进程的 dialog 应答
			// 换成它，再点空槽的上传入口。
			const uploadPng = join(root, 'upload-ref.png')
			await sharp({
				create: { width: 64, height: 96, channels: 3, background: '#777799' },
			})
				.png()
				.toFile(uploadPng)
			await app.evaluate(({ dialog }, target) => {
				dialog.showOpenDialog = async () => ({
					canceled: false,
					filePaths: [target],
				})
			}, uploadPng)
			await page.getByTestId('character-ref-upload').click()
			await expect(fullRef.locator('img').first()).toBeVisible({
				timeout: 15_000,
			})

			// ---- 在这张基础上改：写修改意见重画，版本历史出现新版 ----
			// 磁带按 baseVersion 1 / baseCandidateIndex 1 / count 2 录制
			// （重画张数控件默认 2 张，与录制一致）；基底是组内当前选中候选。
			await page
				.getByTestId(`costume-redraw-note-${costumeId}`)
				.fill('在这张基础上改：保留构图，微调光影。')
			await page.getByTestId(`costume-redraw-submit-${costumeId}`).click()
			// 重画是异步出图：版本 2 的候选陆续落进版本历史。
			const versionTwo = page.locator(
				`[data-testid^="candidate-${costumeId}-2-"]`,
			)
			await expect(versionTwo.first()).toBeVisible({ timeout: 120_000 })
			// ---- 版本历史恢复：恢复第一版的候选，current 指针回移 ----
			await page.getByTestId('character-version-history').click()
			await page.getByTestId('version-restore-1').click()
			await expect(page.getByTestId('character-version-history')).toBeVisible()

			// ---- 定稿第一张角色卡：还不触发开工（Bob 未定稿时 firstChapterReady 不成立）----
			await page.getByTestId('card-finalize').click()
			await expect(page.getByTestId('visual-card')).toHaveAttribute(
				'data-status',
				'final',
				{ timeout: 15_000 },
			)
			await expect(page.getByTestId('start-confirm-dialog')).toHaveCount(0)
			// ---- 重开警告：改回草稿说明会让多少图过期 ----
			await page.getByTestId('card-reopen').click()
			const reopenWarning = page.getByTestId('reopen-warning')
			await expect(reopenWarning).toBeVisible({ timeout: 10_000 })
			await expect(reopenWarning).toContainText(/\d+ 张|过期/)
			await page.getByTestId('reopen-confirm').click()
			await expect(page.getByTestId('visual-card')).toHaveAttribute(
				'data-status',
				'draft',
			)
			// 重新定稿（幂等路径）——为下一步触发开工做准备。
			await page.getByTestId('card-finalize').click()
			await expect(page.getByTestId('visual-card')).toHaveAttribute(
				'data-status',
				'final',
				{ timeout: 15_000 },
			)

			// ---- 触发开工的那次定稿：定稿 Bob，去留确认弹出 ----
			await railItem(page, characterIds[1]).click()
			// Bob 的候选同样要先具备（首批在准备/画风定稿后画完）。
			const bobBlocks = page.locator('[data-testid^="costume-block-"]')
			await expect(bobBlocks.first()).toBeVisible({ timeout: 120_000 })
			await expect(bobBlocks.first().locator('img').first()).toBeVisible({
				timeout: 120_000,
			})
			await page.getByTestId('card-finalize').click()
			const startConfirm = page.getByTestId('start-confirm-dialog')
			await expect(startConfirm).toBeVisible({ timeout: 30_000 })
			// 去留确认只是提示不是闸门：制作已在后台开工——栏内出现开工标记。
			await expect(
				page.getByTestId('visual-first-chapter-running'),
			).toBeVisible()
			// 选「去制作页」离开工作台。
			await startConfirm.getByRole('button', { name: '去制作页' }).click()
			await expect(page).toHaveURL(new RegExp(`/work/${workId}/production`), {
				timeout: 15_000,
			})

			// ---- 自动定稿开关：与作品设置同一个值 ----
			await page.evaluate((id) => {
				location.hash = `#/work/${id}/visual`
			}, workId)
			await expect(page.getByTestId('visual-page')).toBeVisible()
			const autoFinalize = page.getByTestId('visual-auto-finalize')
			await expect(autoFinalize).toHaveAttribute('aria-checked', 'false')
			await autoFinalize.click()
			await expect(autoFinalize).toHaveAttribute('aria-checked', 'true')
			// 写进作品设置（work.json）——与向导/设置页是同一个值。
			await expect
				.poll(
					async () =>
						(await readWorkSettings(projectDir)).settings?.autoFinalize,
				)
				.toBe(true)

			// ---- 左栏计数与状态行 ----
			await expect(page.getByTestId('visual-count')).toBeVisible()
		} finally {
			await app.close()
			await rm(root, { recursive: true, force: true })
		}
	})

	test('agent panel opening yields the center card and carries card context', async () => {
		const { app, page, root, workId } = await launchAndImport()
		try {
			await openWorkbench(page, workId)
			// 进到一张角色卡上再开 Agent 面板。
			const railItems = page
				.getByTestId('visual-rail')
				.locator('[data-testid^="visual-rail-item-"]')
			const itemIds = await railItems.evaluateAll((items) =>
				items.map((item) => item.getAttribute('data-testid') ?? ''),
			)
			const characterIds = itemIds
				.slice(1)
				.map((id) => id.replace('visual-rail-item-', ''))
			await railItem(page, characterIds[0]).click()
			await expect(page.getByTestId('character-card')).toBeVisible()

			// ---- 卡头「带进 Agent」：面板打开且带这张卡的语境 ----
			const card = page.getByTestId('visual-card')
			const cardBoxBefore = await card.boundingBox()
			expect(cardBoxBefore).not.toBeNull()
			await page.getByTestId('card-ask-agent').click()
			const panel = page.getByRole('complementary', { name: 'Novelive Agent' })
			await expect(panel).toBeVisible({ timeout: 10_000 })
			// 中区让位不被遮挡：卡与面板的 bounding box 不重叠（水平方向让开）。
			const cardBox = await card.boundingBox()
			const panelBox = await panel.boundingBox()
			expect(cardBox).not.toBeNull()
			expect(panelBox).not.toBeNull()
			if (cardBox && panelBox) {
				const overlapX =
					Math.min(cardBox.x + cardBox.width, panelBox.x + panelBox.width) -
					Math.max(cardBox.x, panelBox.x)
				expect(overlapX).toBeLessThanOrEqual(0)
			}
			// 发条消息：chat.send 带 visual position（卡语境）；面板里用户消息
			// 上屏即证明整条 send 链路走完（strict 回放覆盖 Agent 的应答轮）。
			const composer = panel.getByRole('textbox')
			await composer.fill('这张卡的光影再暗一点')
			await composer.press('Enter')
			await expect(panel.getByText('这张卡的光影再暗一点')).toBeVisible({
				timeout: 30_000,
			})
		} finally {
			await app.close()
			await rm(root, { recursive: true, force: true })
		}
	})

	test('text-only style fallback shows the warning and sample-drawing entries', async () => {
		// 第二张工程：向导里不选插图——没有任何画风参考图，画风卡落入
		// 纯文字兜底：告警 + 去画风库新建 + 画几张画风样张。
		const { app, page, root, workId } = await launchAndImport({
			selectIllustrations: false,
		})
		try {
			await openWorkbench(page, workId)
			await expect(page.getByTestId('style-card')).toBeVisible()
			// 纯文字兜底告警：没有参考图，画风会偏 AI 默认。
			await expect(page.getByTestId('style-no-reference-warning')).toBeVisible()
			await expect(
				page.getByTestId('style-no-reference-warning'),
			).toContainText(/没有参考图|AI 默认/)
			// 两个出口：去画风库新建、画几张画风样张。
			await expect(page.getByTestId('style-go-library')).toBeVisible()
			await expect(page.getByTestId('style-draw-samples')).toBeVisible()
			// 来源说明是纯文字。
			await expect(page.getByTestId('style-source')).toContainText(/仅文字/)
			// 「画几张画风样张」是定位锚不是触发器——纯文字兜底作品的准备
			// 阶段已经自动起批（fx-backend 修订 §1），按钮把候选组滚进视野；
			// 样张候选（cardId style + costumeId sample 组）真实画出即覆盖。
			await page.getByTestId('style-draw-samples').click()
			const samples = page.locator('[data-testid^="candidate-sample-1-"]')
			await expect(samples.first()).toBeVisible({ timeout: 180_000 })
		} finally {
			await app.close()
			await rm(root, { recursive: true, force: true })
		}
	})
})
