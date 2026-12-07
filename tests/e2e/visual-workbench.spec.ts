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
			NL_REPLAY_MISSING_LOG: join(root, 'missing.log'),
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
	// 插图与参考步（核对步「跳过核对」直达的第 2 步）：EPUB 插图默认
	// 不入选（后端建议为空），两张都勾上——人设图经裁切进人物参考与
	// 造型候选，彩色图参与画风来源判定（磁带录制时驱动写入同一批
	// 入选 id）。自动定稿保持默认关。勾选框的可访问名是 img alt 与
	// 说明文字的串接，按插图参考组整组圈而不是按名匹配。
	if (options?.selectIllustrations !== false) {
		const illustrationsGroup = page.getByRole('group', { name: /插图参考/ })
		for (const checkbox of await illustrationsGroup.getByRole('checkbox').all())
			if (!(await checkbox.isChecked())) await checkbox.check()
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
			// 两个第一章主要角色卡在栏内（id 由设定集生成，经 testid 前缀枚举）——
			// 卡行在准备阶段注册，工作台打开时可能还没齐：先等够三张再枚举。
			await expect(railItems).toHaveCount(3, { timeout: 120_000 })
			const itemIds = await railItems.evaluateAll((items) =>
				items.map((item) => item.getAttribute('data-testid') ?? ''),
			)
			expect(itemIds[0]).toBe('visual-rail-item-style')
			const characterIds = itemIds
				.slice(1)
				.map((id) => id.replace('visual-rail-item-', ''))
			expect(characterIds.length).toBeGreaterThanOrEqual(2)
			// 左栏实名（W2-06）：任务 06 把设定集角色名直接投影到卡数据上，
			// 候选批次落库前左栏也必须显示真名——「角色 N」序号回落永不出现
			// （磁带世界里 Ada/Bob 的名字在综合阶段就已解析进设定集）。
			await expect(railItem(page, characterIds[0])).toContainText('Ada')
			await expect(railItem(page, characterIds[1])).toContainText('Bob')
			await expect(rail).not.toContainText(/角色 \d/)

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
			// 页头定稿计数（开工前的呈现）：画风定稿后至少 1 张已定稿。
			await expect(page.getByTestId('visual-count')).toBeVisible()
			await expect(page.getByTestId('visual-count')).toContainText(/1\s*\//)

			// ---- 自动定稿开关在第一章开工前就可用（评审修复：work.getSettings
			// 是作品级读取，不借道章节行——视觉待定稿期间章节文件尚未提交，
			// editor.snapshot 必抛；开关恰恰在这个阶段最需要可用）。此时第一章
			// 远未开工：开关必须已加载完毕（enabled）且默认关。点击写回的落盘
			// 断言在旅程末尾（开工后）做，这里只钉「第一章存在前已可用」。----
			const autoFinalizeEarly = page.getByTestId('visual-auto-finalize')
			await expect(autoFinalizeEarly).toBeEnabled({ timeout: 15_000 })
			await expect(autoFinalizeEarly).toHaveAttribute('aria-checked', 'false')

			// ---- 等待视觉定稿的队列投影（fx-ui §2）：书库卡片与全局制作
			// 队列抽屉都亮「视觉设定等你定稿」——准备已跑完、卡行已注册，
			// 但放行门未开（角色卡全是草稿）。书库卡的主入口此时直达工作台。
			await page.getByRole('link', { name: '书库', exact: true }).click()
			const libraryCard = page
				.getByRole('link', { name: workbenchTitle })
				.first()
			await expect(libraryCard).toBeVisible({ timeout: 30_000 })
			await expect(libraryCard.getByText('视觉设定等你定稿')).toBeVisible()
			// 全局制作队列抽屉：视觉待定稿的行单列「等你定稿」段。
			await page.getByRole('button', { name: /全局制作状态/ }).click()
			const queueDrawer = page.getByRole('dialog', { name: '制作队列' })
			await expect(queueDrawer).toBeVisible({ timeout: 10_000 })
			const pendingRow = queueDrawer.getByRole('link', {
				name: new RegExp(workbenchTitle),
			})
			await expect(pendingRow).toBeVisible()
			await expect(pendingRow.getByText('视觉设定等你定稿')).toBeVisible()
			// 队列行主入口直达工作台——跟它走进视觉页再继续旅程。
			await pendingRow.click()
			await expect(page.getByTestId('visual-page')).toBeVisible({
				timeout: 15_000,
			})
			await expect(page).toHaveURL(new RegExp(`/work/${workId}/visual`))
			// 回到画风定稿后的同一张卡语境：重选 Ada 继续角色卡断言
			// （书库/队列往返后选中态可能留在 style 上，点击幂等）。
			await adaRail.click()
			await expect(page.getByTestId('character-card')).toBeVisible()

			// ---- 角色卡：参考图、外形卡来源标记、人物标签、造型候选 ----
			// 全身与脸部参考（插图裁切真实落盘）：img 真实渲染。
			const fullRef = page.getByTestId('character-ref-full')
			const faceRef = page.getByTestId('character-ref-face')
			await expect(fullRef.locator('img').first()).toBeVisible({
				timeout: 60_000,
			})
			await expectImagesLoaded(fullRef.locator('img'))
			await expectImagesLoaded(faceRef.locator('img'))
			// 外形卡字段带来源标记：标记是带中文 aria-label 的 lucide 图标
			// （来自插图 / 来自原文）。来源判定的事实层（card-patch.ts）：写作端
			// 按卡片级兜底——有裁图输入的卡视觉字段全部以插图为准，纯文字卡
			// 全部来自原文。盒带里 Ada 与 Bob 都有裁图（duo 拆裁），所以字段行
			// 必须逐个带「来自插图」；「来自原文」在这盒磁带的世界里不存在
			// （没有无裁图的角色），逐字段混合粒度是任务 08 Notes 留待下一轮
			// 录制扩展的契约——这里断言磁带事实能支撑的最强形式。
			const appearanceFields = page.locator(
				'[data-testid^="character-appearance-"]',
			)
			await expect(appearanceFields.first()).toBeVisible()
			const illustrationMarks = page.getByLabel('来自插图')
			await expect(illustrationMarks.first()).toBeVisible()
			expect(await illustrationMarks.count()).toBeGreaterThanOrEqual(2)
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

			// ---- 造型候选的选择可供性（D-03）：未选用时网格下方恒显提示
			// 「不选时定稿将采用方案 1」（installCostumeCandidate 首次安装退回
			// 最新版第一张的事实），每张未选中候选图右上角是空圈、选中态
			// 同一位置是对勾徽章——静态可供性不再只靠悬停浮起。初始没有任何
			// current 指针（首次安装前），提示必须走未选用分支。
			const hint = page.getByTestId(`costume-selection-hint-${costumeId}`)
			await expect(hint).toBeVisible()
			await expect(hint).toContainText('方案 1')
			await expect(hint).not.toContainText('已选用')
			// ---- 参考图操作：换一张（可选其他角色的裁图）、删除、上传 ----
			// 顺序按磁带录制（drive.ts）：参考图操作在重画之前，上传随即卸除
			// ——它们本身不产生模型请求，但上传的随机落盘路径会泄进演出请求体
			// （开工前必须卸掉，理由见上传断言之后的卸载注释与 cassette README）。
			await fullRef.hover()
			await fullRef.getByTestId('character-ref-swap').click()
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
			await fullRef.getByTestId('character-ref-delete').click()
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
			await fullRef.getByTestId('character-ref-upload').click()
			await expect(fullRef.locator('img').first()).toBeVisible({
				timeout: 15_000,
			})
			// 上传随即卸除（与磁带录制同一顺序）：产品级上传落盘路径带随机
			// UUID，normalizeIds 不认得这个形状——留着它开工时演出请求嵌的
			// bible 路径与录制逐字节不同，strict 回放脱漏即抛错，第一章的
			// 演出/出图永远跑不完，拆卸时制作会话悬在半空。卸掉上传后 bible
			// 在开工一刻无随机路径，全部请求键字节复现（cassette README）。
			await fullRef.hover()
			await fullRef.getByTestId('character-ref-delete').click()
			await expect(fullRef.locator('img')).toHaveCount(0)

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
			// 入口在卡头的「更多」菜单里（DropdownItem 携带 testid）。
			await page
				.getByTestId('character-card')
				.getByRole('button', { name: '更多' })
				.click()
			await page.getByTestId('character-version-history').click()
			// 磁带录制的恢复是版本 1 的候选 2（restoreVersion 的 candidateIndex
			// 入参）——恢复按钮按版本+候选粒度挂 testid。
			await page.getByTestId('version-restore-1-2').click()
			// 恢复无模型调用：抽屉里版本 1 其余候选的恢复按钮还在（可重复点）。
			await expect(page.getByTestId('version-restore-1-1')).toBeVisible()

			// ---- 定稿第一张角色卡：还不触发开工（Bob 未定稿时 firstChapterReady 不成立）----
			await page.getByTestId('card-finalize').click()
			await expect(page.getByTestId('visual-card')).toHaveAttribute(
				'data-status',
				'final',
				{ timeout: 15_000 },
			)
			await expect(page.getByTestId('start-confirm-dialog')).toHaveCount(0)
			// ---- 重开警告：改回草稿说明会让多少图过期 ----
			// 「改回草稿」在卡头「更多」菜单里（仅定稿态出现）。
			await page
				.getByTestId('character-card')
				.getByRole('button', { name: '更多' })
				.click()
			await page.getByTestId('card-reopen').click()
			const reopenWarning = page.getByTestId('reopen-warning')
			await expect(reopenWarning).toBeVisible({ timeout: 10_000 })
			// 过期计数的事实层（评审修复后重开警告带真实张数 staleCount）：
			// 重开说明会让多少「已用这张卡画好的图」过期——旅程走到这里第一章
			// 尚未开工（Bob 未定稿），制作管线一张成图都没画，可过期数诚实为
			// 0，界面落零计数文案分支（尚未开工的图会重新等待）。非零分支
			// （「已用它画好的 N 张图会标为过期」）需要章节出图之后重开才存在，
			// 本磁带旅程不经过。
			await expect(reopenWarning).toContainText(/过期|重新等待/)
			// 零计数分支的排他钉法：不谎称有图会过期（真实计数是 0 时
			// 「N 张图会标为过期」文案绝不出现）。
			await expect(reopenWarning).not.toContainText('张图会标为过期')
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
			// 选「去制作页」离开工作台（确认钮带 start-confirm-ok 测试id）。
			await page.getByTestId('start-confirm-ok').click()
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

			// ---- 开工后的页头：firstChapterReady 成立后定稿计数换成
			// 「第一章制作中」状态行（设计如此），计数不再渲染——开工前的
			// 计数已在画风定稿时断言过。
			await expect(page.getByTestId('visual-count')).toHaveCount(0)

			// ---- 第一章跑到 confirm-first（确认点 2 = 作品设置开关
			// 「第一章做完后停下」，磁带旅程的终点）：制作页出现确认第一章
			// 入口。磁带录制只到这里——等它落定再上第二章行已在的证据，
			// 拆卸时没有在飞会话，app.close 利落收掉（strict 回放约 18 秒
			// 跑完，见 cassette README）。
			await page.evaluate((id) => {
				location.hash = `#/work/${id}/production`
			}, workId)
			await expect(page.getByRole('link', { name: '确认第一章' })).toBeVisible({
				timeout: 300_000,
			})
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
			// 卡行在准备阶段注册，工作台打开时可能还没齐：先等够三张再枚举。
			await expect(railItems).toHaveCount(3, { timeout: 120_000 })
			const itemIds = await railItems.evaluateAll((items) =>
				items.map((item) => item.getAttribute('data-testid') ?? ''),
			)
			const characterIds = itemIds
				.slice(1)
				.map((id) => id.replace('visual-rail-item-', ''))
			await railItem(page, characterIds[0]).click()
			await expect(page.getByTestId('character-card')).toBeVisible()

			// ---- 卡头「带进 Agent」：面板打开且带这张卡的语境 ----
			// 覆盖断言量的是看得见的卡本身（character-card 区域）：visual-card
			// 测试id在中区容器上，让位靠容器内边距把卡内容推出面板覆盖范围，
			// 容器自身的 border-box 始终满幅、不能作为测量对象。
			const card = page.getByTestId('character-card')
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

			// ---- 页头操作组让位（D-04）：Agent 面板打开时页头的计数 /
			// 全部定稿 / 更多仍然完整可见、不与面板 bounding box 水平重叠
			// （padding-inline-end 与 centerColumn 同链）。
			const headerTargets = [
				page.getByTestId('visual-count'),
				page.getByTestId('finalize-all'),
				// 页头「更多」触发钮有专属 testid（卡头同名 Dropdown 并存时不串）。
				page.getByTestId('visual-more'),
			]
			for (const target of headerTargets) {
				await expect(target).toBeVisible()
				const box = await target.boundingBox()
				expect(box).not.toBeNull()
				if (box && panelBox) {
					const overlapX =
						Math.min(box.x + box.width, panelBox.x + panelBox.width) -
						Math.max(box.x, panelBox.x)
					expect(overlapX).toBeLessThanOrEqual(0)
				}
			}
			// 发条消息：chat.send 带 visual position（卡语境）；面板里用户消息
			// 上屏即证明整条 send 链路走完（strict 回放覆盖 Agent 的应答轮）。
			const composer = panel.getByRole('textbox')
			await composer.fill('这张卡的光影再暗一点')
			await composer.press('Enter')
			await expect(panel.getByText('这张卡的光影再暗一点')).toBeVisible({
				timeout: 30_000,
			})
			// 应答轮的诚实终态：磁带没有录这轮聊天（驱动序列不走 chat 服务——
			// 录制面只有 production 路径），strict 回放在模型请求上脱漏即抛，
			// 面板把分类后的失败落成终态行（role=status 的「失败」行）。等到
			// 终态再拆——chat 的 active run 随终态 settle，app.close 的拆卸
			// （closeService 等所有 active run 落定）才不会悬在半空：这是
			// 断言本身之外的刚性收尾，不是装饰。
			await expect(
				panel.getByRole('status').filter({ hasText: '失败' }).first(),
			).toBeVisible({ timeout: 60_000 })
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
			// 「画几张画风样张」按钮与 production.drawStyleSamples 的命令接线
			// （评审修复：05 接口的按需入口真正起批）：纯文字兜底作品的准备
			// 阶段已经自动起批（fx-backend 修订 §1）——样张组存在时按钮退化
			// 为定位锚，把候选组滚进视野而不重复起批；它必须可点（不在
			// disabled/drawing 卡死态）。点击后样张候选（cardId style +
			// costumeId sample 组）真实画出即覆盖整条 drawStyleSamples 车道。
			const drawSamplesButton = page.getByTestId('style-draw-samples')
			await expect(drawSamplesButton).toBeEnabled()
			await drawSamplesButton.click()
			// 点击后按钮不失联：要么仍在（定位锚语义，批次在飞时短暂
			// disabled 随即恢复），要么样张组已带着候选出现在视野里。
			const samples = page.locator('[data-testid^="candidate-sample-1-"]')
			await expect(samples.first()).toBeVisible({ timeout: 180_000 })
			// 样张真实渲染（非占位、非破碎）——drawStyleSamples 起批的终态
			// 证据：候选图字节落盘且 <img> 解码成功。
			await expectImagesLoaded(samples.first().locator('img'))
		} finally {
			await app.close()
			await rm(root, { recursive: true, force: true })
		}
	})
})
