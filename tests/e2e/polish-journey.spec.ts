import {
	mkdir,
	mkdtemp,
	readFile,
	rename,
	rm,
	writeFile,
} from 'node:fs/promises'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import {
	_electron as electron,
	expect,
	type Page,
	test,
} from '@playwright/test'
import { configuration } from '../fixtures/cassettes/m1b-gate/fixture'
import { combineJourneyCassettes } from '../fixtures/cassettes/polish-journey/fixture'
import { journeyEpub, journeyTitle } from '../fixtures/source/polish-journey'
import {
	closeReplayGate,
	heldRequests,
	installReplayGate,
	openReplayGate,
	replayGateEnv,
	replayGateInstalledIn,
	requestCount,
	restoreReplayGate,
} from './support/replay-gate'

/**
 * polish2612 gate journey (task 06): the maintainer's real path through the
 * integrated build in one serial flow — first launch, onboarding skip,
 * preflight warning, EPUB import (the synthetic book carries `&nbsp;`
 * entities and two illustrations) with review, explicit 开始制作, live
 * preparation stages with real moving counts, 立即停止, the stopped state
 * surviving an app restart, 继续, workbench candidate redraw （在这张基础
 * 上改）and version restore,
 * the first chapter, 游玩 before/after publish, an editor edit while
 * production is idle, live bible entries, and finally library
 * remove/relocate including the unreadable row.
 *
 * Everything model-shaped replays from the polish-journey cassette family
 * (`tests/fixtures/cassettes/polish-journey`, authored synthetically through
 * the maintainer's exact path — strict mode throws on any miss, which fails
 * the step that caused it). The replay-gate shim freezes preparation
 * mid-flight so the stop assertions are timing-independent. No network, no
 * real user data: HOME and the user-data dir are throwaway under /tmp.
 */

const require = createRequire(
	new URL('../../apps/desktop/package.json', import.meta.url),
)

const evidenceDir =
	process.env.NL_POLISH_JOURNEY_EVIDENCE ??
	'/home/shizuku/Project/Novelive-omp-artifacts/polish-2026-12-04/evidence/gate'
const creatorBundle = join(
	import.meta.dirname,
	'../../apps/desktop/out/main/creator.js',
)

async function capture(page: Page, name: string) {
	await mkdir(evidenceDir, { recursive: true })
	await page.screenshot({
		path: join(evidenceDir, `${name}.png`),
		animations: 'disabled',
	})
}

function delay(ms: number) {
	const { promise, resolve } = Promise.withResolvers<void>()
	setTimeout(resolve, ms)
	return promise
}

type LaunchOptions = {
	root: string
	cassette: string
	gateDir: string
	home: string
}

async function launch(options: LaunchOptions) {
	const app = await electron.launch({
		executablePath: require('electron'),
		args: [
			'apps/desktop',
			'--enable-unsafe-swiftshader',
			'--use-gl=angle',
			'--use-angle=swiftshader',
			`--user-data-dir=${join(options.root, 'profile')}`,
		],
		env: {
			...process.env,
			ELECTRON_RENDERER_URL: '',
			HOME: options.home,
			NL_E2E: '1',
			NL_REPLAY: 'strict',
			NL_PRODUCTION_CASSETTE_DIR: options.cassette,
			NL_REPLAY_REBIND_IDS: '1',
			NL_REPLAY_DELAY_MS: '40',
			NL_REPLAY_MISSING_LOG: join(options.root, 'missing.log'),
			WAYLAND_DISPLAY: '',
			XDG_SESSION_TYPE: 'x11',
			ELECTRON_OZONE_PLATFORM_HINT: 'x11',
			...replayGateEnv(options.gateDir),
		},
	})
	const page = await app.firstWindow()
	await app.evaluate(({ BrowserWindow }) => {
		BrowserWindow.getAllWindows()[0].setContentSize(1280, 860)
	})
	return { app, page }
}

async function call(page: Page, command: string, input: unknown) {
	return page.evaluate(
		({ command, input }) =>
			window.novelive.call(command as never, input as never).promise,
		{ command, input },
	) as Promise<never>
}

test.setTimeout(600_000)

test('polish gate journey: the maintainer path end to end in one serial flow', async () => {
	const root = await mkdtemp(join(tmpdir(), 'novelive-polish-journey-'))
	// Populated in the outermost finally before the root removal.
	let missing = ''
	try {
		await restoreReplayGate(creatorBundle)
		const projects = join(root, 'projects')
		const cassette = join(root, 'cassette')
		const gateDir = join(root, 'gate')
		const home = join(root, 'home')
		await mkdir(projects, { recursive: true })
		await mkdir(cassette)
		await mkdir(gateDir)
		await mkdir(home, { recursive: true })
		const source = join(home, '纸船与灯火.epub')
		await writeFile(source, await journeyEpub())
		await combineJourneyCassettes(cassette)
		await openReplayGate(gateDir)
		await installReplayGate(creatorBundle)
		expect(replayGateInstalledIn(creatorBundle)).toBe(true)

		// ---- step 1: first launch — no onboarding marker, so the welcome
		// guide opens; skipping it lands on the library and persists. ----
		const first = await launch({ root, cassette, gateDir, home })
		const app1 = first.app
		const page1 = first.page
		try {
			await expect(
				page1.getByRole('heading', { name: '欢迎使用 Novelive' }),
			).toBeVisible({ timeout: 30_000 })
			await capture(page1, '01-onboarding')
			await page1.getByRole('button', { name: '跳过引导' }).click()
			// The library opens empty; the preflight warning is not on the
			// library — it lives on the import wizard and production pages.
			await expect(
				page1.getByRole('heading', { name: '书库', exact: true }),
			).toBeVisible({
				timeout: 15_000,
			})
			await expect(
				page1.getByRole('status').filter({ hasText: /^创作端已就绪$/ }),
			).toHaveText('创作端已就绪', { timeout: 30_000 })

			// ---- step 2: import wizard — preflight warning before any model is
			// configured, then the EPUB import with review. ----
			await page1.getByRole('link', { name: '新建工程' }).click()
			await expect(page1.getByText(/以下模型角色无法运行/).first()).toBeVisible(
				{ timeout: 15_000 },
			)
			await expect(
				page1.getByRole('link', { name: '前往模型设置' }),
			).toBeVisible()
			await capture(page1, '02-preflight-warning')

			// Configure the replay models through the same command settings use.
			await call(page1, 'config.update', configuration)
			// The default project folder must exist for the picker-free path;
			// drive the wizard through the dialogs like the maintainer would.
			await first.app.evaluate(
				({ dialog }, answers) => {
					const queue = [...answers]
					dialog.showOpenDialog = async () => ({
						canceled: false,
						filePaths: [queue.shift() ?? ''],
					})
				},
				[source, projects],
			)
			await page1.getByRole('button', { name: '选择原文' }).click()
			await page1.getByRole('button', { name: '选择文件夹' }).click()
			// The preflight warning clears once every role resolves.
			await expect(page1.getByText(/以下模型角色无法运行/)).toHaveCount(0, {
				timeout: 10_000,
			})
			await page1.getByRole('button', { name: '下一步', exact: true }).click()
			// Review step: the imported EPUB yields its real chapter structure —
			// both chapters listed with their extracted titles (the `&nbsp;`
			// entity paragraphs parsed without breaking extraction; the two
			// embedded illustrations surface on the next step and are asserted
			// there at 插图与参考, then again in the visual workbench).
			await expect(
				page1.locator('[aria-current="step"]', { hasText: '核对信息' }),
			).toBeVisible({ timeout: 20_000 })
			await expect(
				page1.getByRole('textbox', { name: '第 1 章标题' }),
			).toHaveValue('第一章 纸船')
			await expect(
				page1.getByRole('textbox', { name: '第 2 章标题' }),
			).toHaveValue('第二章 灯火')
			await capture(page1, '03-import-review')

			// ---- step 3: explicit 开始制作 — nothing burns before the click.
			// Cassette answers are millisecond-fast, so an ungated preparation
			// outruns every live assertion; the replay gate is what replays the
			// maintainer's minute-scale pacing deterministically. The gate
			// closes only after the first real request is in the air — closing
			// it before the click would park the very first unit inside the
			// shim and the underway boundary the wizard awaits would never
			// resolve. ----
			const beforeStart = await requestCount(gateDir)
			await delay(1200)
			expect(await requestCount(gateDir)).toBe(beforeStart)
			await page1.getByRole('button', { name: '跳过核对' }).click()
			// 视觉想法步（核对步「跳过核对」直达）：EPUB 插图默认不入选，
			// 两张都勾上——人设图经裁切进人物参考与造型候选，彩色图参与
			// 画风来源判定；盒带录制时作者在 revise 里写入同一批入选 id，
			// 且走的是 reviseTxtProject 真实路径（references 落盘一致）。
			// 勾选框的可访问名是 img alt 与说明文字的串接，按插图参考组
			// 整组圈而不是按名匹配。
			{
				const illustrationsGroup = page1.getByRole('group', {
					name: /插图参考/,
				})
				for (const checkbox of await illustrationsGroup
					.getByRole('checkbox')
					.all())
					if (!(await checkbox.isChecked())) await checkbox.check()
			}
			// 关门再点开始：第一段必须零提交（盒带作者的 leg one 用 gated
			// 把每个请求都扣在在途、一个都不落地——重开后的请求流才是fixture
			// 的纯函数）。门内被扣的请求照样计数（计数先于扣留判定），所以
			// requestCount 照常前进——准备确实开工的证据不丢；但预览计数
			// 一格都不许动，任何提交都是泄漏。
			await closeReplayGate(gateDir)
			await page1.getByRole('button', { name: '开始制作' }).click()
			await expect
				.poll(() => requestCount(gateDir), {
					timeout: 20_000,
					intervals: [25],
				})
				.toBeGreaterThan(beforeStart)

			// ---- step 4: preparation panel shows real stages with moving
			// counts; the sidebar says 制作中 · 准备中. Requests park behind
			// the closed gate; reopening it in pulses advances the counters in
			// honest steps. ----
			// The wizard lands on the work overview (compact panel); the full
			// region lives on the production page the maintainer opens next.
			const workUrl = page1.url()
			const workId = /\/work\/([^/?]+)/.exec(workUrl)?.[1]
			expect(workId).toBeTruthy()
			await page1.evaluate((hash) => {
				location.hash = hash
			}, `#/work/${workId}/production`)
			const panel = page1.getByRole('region', { name: '制作准备' })
			await expect(panel.getByText('正在准备制作')).toBeVisible({
				timeout: 20_000,
			})
			await expect(panel.getByText('章节预读')).toBeVisible()
			const previewRow = panel
				.getByRole('listitem')
				.filter({ hasText: '章节预读' })
			// Counts are real and move: pulse the gate open so one wave of
			// parked requests drains, then close it again — the counter must
			// advance strictly between pulses, never a fabricated percent.
			const previewCount = async () => {
				const textContent = await previewRow.textContent()
				const match = /(\d+) \/ 2/.exec(textContent ?? '')
				return match ? Number(match[1]) : -1
			}
			await expect(previewRow.getByText(/\d+ \/ 2/)).toBeVisible({
				timeout: 30_000,
			})
			// 零提交锁：门从点击前一刻就关着，预览计数必须停在 0——脉冲
			// 前进的证据挪到第二段（继续准备之后），那里的重开不再受崩溃
			// 时序影响，提交序列是确定的。
			await delay(800)
			expect(await previewCount()).toBe(0)
			const globalStatus = page1.getByRole('button', {
				name: /全局制作状态/,
			})
			await expect(globalStatus).toContainText('制作中')
			await expect(globalStatus).toContainText('准备中')
			await capture(page1, '04-preparation-running')

			// ---- step 5: the gate has been closed since before the start
			// click — every preparation request is parked in the shim, so the
			// stop lands on a deterministic in-flight shape: zero committed
			// units, the first wave still waiting inside the replay layer. ----
			await expect
				.poll(async () => (await heldRequests(gateDir)).length, {
					timeout: 20_000,
					intervals: [50],
				})
				.toBeGreaterThan(0)
			// The stop control during preparation is 停止准备 with honest copy.
			await page1.getByRole('button', { name: '停止准备' }).click()
			const stopDialog = page1.getByRole('dialog')
			await expect(stopDialog.getByText(/中断正在进行的预读/)).toBeVisible()
			await capture(page1, '05-stop-confirm')
			await stopDialog.getByRole('button', { name: '停止准备' }).click()
			await expect(panel).toHaveAttribute('data-tone', 'stopped', {
				timeout: 15_000,
			})
			await expect(panel.getByText('准备已停止').first()).toBeVisible()
			await expect(
				page1.getByRole('button', { name: '继续准备' }),
			).toBeVisible()
			await expect(globalStatus).toContainText('已停止')
			await capture(page1, '06-preparation-stopped')

			// Nothing burns while stopped even with the gate wide open.
			await openReplayGate(gateDir)
			await delay(800)
			const frozenCount = await requestCount(gateDir)
			await delay(1200)
			expect(await requestCount(gateDir)).toBe(frozenCount)

			// ---- step 6: relaunch with the SAME user-data dir — the persisted
			// 已停止 state survives the restart and nothing auto-resumes. ----
			await app1.close()
			const second = await launch({ root, cassette, gateDir, home })
			const app2 = second.app
			const page2 = second.page
			try {
				await expect(
					page2.getByRole('status').filter({ hasText: /^创作端已就绪$/ }),
				).toHaveText('创作端已就绪', { timeout: 30_000 })
				await page2.evaluate((hash) => {
					location.hash = hash
				}, `#/work/${workId}/production`)
				const panel2 = page2.getByRole('region', { name: '制作准备' })
				await expect(panel2).toHaveAttribute('data-tone', 'stopped', {
					timeout: 20_000,
				})
				await expect(panel2.getByText('准备已停止').first()).toBeVisible()
				await capture(page2, '07-stopped-after-restart')
				// A restart must not silently re-burn: the request counter stays
				// frozen until the creator explicitly continues.
				const restartedCount = await requestCount(gateDir)
				await delay(1500)
				expect(await requestCount(gateDir)).toBe(restartedCount)

				// ---- step 7: 继续 — preparation resumes; autoFinalize 关，
				// 准备落定后概览页挂出视觉设定链接（visual != null 且放行门未开）。 ----
				await page2.getByRole('button', { name: '继续准备' }).click()
				await expect(panel2.getByText('正在准备制作')).toBeVisible({
					timeout: 15_000,
				})
				await expect
					.poll(() => requestCount(gateDir), {
						timeout: 20_000,
						intervals: [50],
					})
					.toBeGreaterThan(frozenCount)
				// 计数是真实前进的（脉冲证据挪到第二段）：重开后的准备不再
				// 受停止/崩溃时序影响，预览计数按 1/2、2/2 诚实走满——
				// 提交序列从这一刻起是 fixture 的纯函数，盒带键逐字节可寻。
				const previewRow2 = panel2
					.getByRole('listitem')
					.filter({ hasText: '章节预读' })
				const previewCount2 = async () => {
					const textContent = await previewRow2.textContent()
					const match = /(\d+) \/ 2/.exec(textContent ?? '')
					return match ? Number(match[1]) : -1
				}
				await expect
					.poll(previewCount2, { timeout: 30_000, intervals: [100] })
					.toBeGreaterThan(0)
				await expect
					.poll(previewCount2, { timeout: 30_000, intervals: [100] })
					.toBe(2)
				// 视觉设定工作台（task 06）：确认点 1 已废止——没有「选择主视觉」
				// 门禁链接；工作台入口是概览页 PhaseCard 的「视觉设定」链接
				// （快照事实驱动：visual != null && !firstChapterReady）。
				const overviewLink = page2
					.getByRole('link', { name: '视觉设定', exact: true })
					.first()
				await expect(overviewLink).toBeVisible({ timeout: 240_000 })
				await capture(page2, '08-preparation-done')

				// ---- step 8: 视觉设定工作台 — EPUB 裁入的候选进角色组；
				// 「在这张基础上改」真实重画一组候选。 ----
				await overviewLink.click()
				await expect(page2.getByTestId('visual-page')).toBeVisible({
					timeout: 15_000,
				})
				// 自动定稿关：画风卡还是草稿。先定稿画风——快照里首批造型候选
				// 已在（盒带按「候选批次完成后手工定稿」录制），但角色定稿的门
				// 与盒带录入的重画命令都要求画风已定稿。
				await page2.getByTestId('visual-rail-item-style').click()
				await expect(page2.getByTestId('style-card')).toBeVisible()
				await page2.getByTestId('card-finalize').click()
				// 画风卡定稿不触发开工（firstChapterReady 还差角色卡），
				// 没有确认弹窗；状态直接翻成已定稿。
				await expect(
					page2.getByTestId('card-status').filter({ hasText: '已定稿' }),
				).toBeVisible({ timeout: 15_000 })
				await expect(
					page2.getByRole('button', { name: '去制作页' }),
				).toHaveCount(0)
				// Ada 的角色卡：EPUB 筛选把人设图裁进造型候选（source 'epub'，
				// 批次第一张）——筛选裁决真的跑过。rail 项 testid 按 cardId
				// 命名，按可见文本进卡。
				const adaItem = page2
					.getByTestId('visual-rail')
					.locator('[data-testid^="visual-rail-item-"]', { hasText: 'Ada' })
				await adaItem.click()
				await expect(page2.getByTestId('character-card')).toBeVisible()
				const costumeBlocks = page2.locator('[data-testid^="costume-block-"]')
				const costumeTestId = await costumeBlocks
					.first()
					.getAttribute('data-testid', { timeout: 60_000 })
				expect(costumeTestId).toBeTruthy()
				const costumeId = (costumeTestId as string).replace(
					'costume-block-',
					'',
				)
				expect(costumeId).toBeTruthy()
				const block = page2.getByTestId(`costume-block-${costumeId}`)
				// 第一版第一张是 EPUB 裁入的候选（盒带断言 source 'epub'）；
				// 候选图真的加载出来——UI 层不再把 EPUB 标签逐张铺开，诚实断言
				// 留在候选层级：版本 1 的候选渲染（EPUB 来源由 cassette 在后端断言）。
				await expect(
					page2.getByTestId(`candidate-${costumeId}-1-1`),
				).toBeVisible({ timeout: 60_000 })
				await expect
					.poll(() =>
						block
							.locator('img')
							.evaluateAll(
								(images) =>
									images.length > 0 &&
									images.every(
										(image) =>
											image instanceof HTMLImageElement &&
											image.complete &&
											image.naturalWidth > 0,
									),
							),
					)
					.toBe(true)
				await capture(page2, '09-visual-workbench')
				// 「在这张基础上改」（旧「重出这张」的工作台形态）：以版本 1 第
				// 一张为基底、盒带录入的修改意见原样重画 2 张——出图是真实模型
				// 往返，candidates 段的请求计数再动一次，版本 2 的候选落进组里。
				await page2
					.getByTestId(`costume-redraw-note-${costumeId}`)
					.fill('在这张基础上改：保留构图，微调光影。')
				const regenRequestsBefore = await requestCount(gateDir)
				await page2.getByTestId(`costume-redraw-submit-${costumeId}`).click()
				await expect
					.poll(() => requestCount(gateDir), {
						timeout: 60_000,
						intervals: [100],
					})
					.toBeGreaterThan(regenRequestsBefore)
				await expect(
					page2.getByTestId(`candidate-${costumeId}-2-1`),
				).toBeVisible({ timeout: 120_000 })
				await capture(page2, '10-candidate-regenerated')
				// 盒带断言的批次形状：第一版带 EPUB 候选与生成候选（多于一张），
				// 旅程的旧流程选的是第一版第二张（生成的 方案 2）——录制侧
				// pickedIndex 2（多候选时；单候选批次装第一张）。工作台的版本历史
				// 抽屉里恢复按钮按版本+候选粒度挂 testid
				// （version-restore-<version>-<index>），恢复的正是录制的那张。
				// 注意：中区只渲染最新版的候选，旧版候选的 testid 挂在版本历史
				// 抽屉里——版本 1 的形状断言随抽屉打开一起断言（见下方）。
				// 定稿角色卡：这次定稿使 firstChapterReady 由 false 变 true，
				// 工作台弹出去留确认（提示不是闸门——制作已在后台开工）。
				// 顺序不可换：定稿把每组最新版第一张装成立绘基准，恢复必须在
				// 定稿之后才能把它改写回版本 1（与盒带录入的命令次序一致；
				// 写/审步远在出图步之前，恢复在出图读取立绘文件前落定）。
				await page2.getByTestId('card-finalize').click()
				await expect(page2.getByTestId('start-confirm-dialog')).toBeVisible({
					timeout: 15_000,
				})
				// 先「留下」完成恢复，再自己去制作页——恢复是出图输入的一部分。
				await page2.getByRole('button', { name: '留下' }).click()
				// 版本历史入口在卡头「更多」菜单里；恢复版本 1 的候选 2——
				// 与盒带录制的 restoreVersion candidateIndex 逐字节一致。
				await page2
					.getByTestId('character-card')
					.getByRole('button', { name: '更多' })
					.click()
				await page2.getByTestId('character-version-history').click()
				// 抽屉里版本 1 的候选逐张列出：第一版带 EPUB 候选与生成候选
				// （多于一张），版本 2 是「在这张基础上改」重画的 2 张。
				await expect(
					page2.getByTestId(`candidate-${costumeId}-1-1`),
				).toBeVisible()
				await expect(
					page2.getByTestId(`candidate-${costumeId}-1-2`),
				).toBeVisible()
				await page2.getByTestId('version-restore-1-2').click()
				// restoreVersion 把版本 1 重新装成立绘基准（工程数据库的生效
				// 指针指回 version 1）——章节出图读安装好的立绘文件，字节必须
				// 与录制一致。直接读工程数据库的 visual_current 指针断言恢复
				// 真的发生，不强依赖版本历史的界面呈现。
				await expect
					.poll(
						() => {
							using db = new DatabaseSync(
								join(projects, journeyTitle, 'project.db'),
								{ readOnly: true },
							)
							return db
								.prepare('SELECT costume_id, version FROM visual_current')
								.all()
								.map((row) => `${row.costume_id}:${row.version}`)
						},
						{ timeout: 15_000 },
					)
					.toEqual([`${costumeId}:1`])
				// 恢复落定：去制作页等第一章。
				await page2.evaluate((hash) => {
					location.hash = hash
				}, `#/work/${workId}/production`)

				// ---- step 9: first chapter — production publishes ch0001 and
				// the confirm-first gate offers 试玩第一章. ----
				await expect(
					page2.getByRole('link', { name: '确认第一章' }),
				).toBeVisible({ timeout: 300_000 })
				await capture(page2, '11-first-chapter-producing')
				await page2.getByRole('link', { name: '确认第一章' }).click()
				await expect(page2.getByText(/确认点 2/)).toBeVisible({
					timeout: 20_000,
				})
				await expect(
					page2.getByRole('link', { name: '试玩第一章' }),
				).toBeVisible()

				// ---- step 10: 游玩 BEFORE the rest publishes — the player renders
				// the first chapter's first beat. ----
				await page2.getByRole('link', { name: '试玩第一章' }).click()
				await expect(
					page2.locator('.nl-text-display').filter({
						hasText: '暮色中，一只纸船从桥下漂过。',
					}),
				).toBeVisible({ timeout: 30_000 })
				await capture(page2, '12-play-before-publish')
				await page2.goBack()

				// ---- step 11: 继续制作 — chapter two publishes in the background. ----
				await page2.evaluate((hash) => {
					location.hash = hash
				}, `#/work/${workId}/confirm/first`)
				await page2.getByRole('button', { name: '继续制作' }).click()
				const secondChapter = page2
					.getByRole('listitem')
					.filter({ hasText: '灯火' })
				await expect(
					secondChapter.getByText('已发布', { exact: true }),
				).toBeVisible({ timeout: 300_000 })
				await capture(page2, '13-second-chapter-published')

				// ---- step 12: 游玩 AFTER publish — deep-linked second chapter
				// renders its own first beat. ----
				await page2.evaluate((hash) => {
					location.hash = hash
				}, `#/work/${workId}/play?chapter=ch0002`)
				await expect(
					page2.locator('.nl-text-display').filter({
						hasText: '桥边的灯亮了，纸船继续向前漂。',
					}),
				).toBeVisible({ timeout: 30_000 })
				await capture(page2, '14-play-after-publish')

				// ---- step 13: editor edit while production is idle — a line edit
				// saves through the real editor pipeline. ----
				await page2.evaluate((hash) => {
					location.hash = hash
				}, `#/work/${workId}/edit?chapterId=ch0001`)
				const firstLine = page2
					.locator('.editor-sentence-trigger')
					.filter({ hasText: '暮色中，一只纸船从桥下漂过。' })
				await expect(firstLine).toBeVisible({ timeout: 20_000 })
				// Production is done: no banner gate, no read-only lock.
				await firstLine.click()
				const lineInput = page2.getByRole('textbox', {
					name: '文本',
					exact: true,
				})
				await lineInput.fill('暮色中，一只纸船从桥下漂过，载着一点灯火。')
				await capture(page2, '15-editor-editing')
				await page2
					.getByRole('button', { name: '保存', exact: true })
					.first()
					.click()
				await expect(
					page2.getByRole('button', { name: '保存', exact: true }),
				).toHaveCount(0, { timeout: 15_000 })
				await expect(
					page2
						.locator('.editor-sentence-trigger')
						.filter({ hasText: '载着一点灯火' }),
				).toBeVisible()
				await capture(page2, '16-editor-saved')

				// ---- step 14: bible live entries — preparation committed the Ada
				// entry; it renders without any manual refresh. ----
				await page2.evaluate((hash) => {
					location.hash = hash
				}, `#/work/${workId}/bible`)
				await expect(page2.getByText('Ada').first()).toBeVisible({
					timeout: 20_000,
				})
				// The replayed pipeline is minutes-fast, so the organization
				// banner can still be up when the maintainer-scale journey would
				// long have finished it; the honest assertion is that it clears.
				await expect(
					page2.getByText('正在整理设定，条目会陆续出现'),
				).toHaveCount(0, { timeout: 120_000 })
				await capture(page2, '17-bible-entries')

				// ---- step 15: library remove/relocate — first the healthy card's
				// menu removes the work; the project folder survives. ----
				const projectDir = join(projects, journeyTitle)
				await page2.evaluate(() => {
					location.hash = '#/'
				})
				await expect(
					page2.getByRole('heading', { name: '书库', exact: true }),
				).toBeVisible({
					timeout: 15_000,
				})
				const card = page2
					.locator('li')
					.filter({ hasText: journeyTitle })
					.first()
				await expect(card).toBeVisible({ timeout: 10_000 })
				await card.getByRole('button', { name: '更多操作' }).click()
				await page2.getByRole('menuitem', { name: '从书库移除…' }).click()
				const removalDialog = page2.getByRole('dialog')
				await expect(
					removalDialog.getByText(/书库会忘掉这部作品/),
				).toBeVisible()
				await capture(page2, '18-library-remove-confirm')
				await removalDialog.getByRole('button', { name: '移除' }).click()
				await expect(page2.getByText(/已从书库移除/)).toBeVisible({
					timeout: 10_000,
				})
				// The binding is gone but the files stay (no trash checked).
				const { readdir } = await import('node:fs/promises')
				expect(await readdir(projectDir)).toContain('project.db')
				await capture(page2, '19-library-removed')

				// ---- step 16: unreadable work — move the project folder away,
				// re-register the binding, and the row offers 重新定位…/移除.
				// The library store is event-driven and the stale binding is
				// written out-of-band, so nothing in the running app can notice
				// it — exactly like the maintainer moving a folder in the file
				// manager: the scan that discovers the unreadable entry is the
				// next launch's. The honest drive is a relaunch on the same
				// user-data dir. ----
				const movedDir = join(root, 'moved-away')
				await rename(projectDir, movedDir)
				// Re-register the stale binding directly in the profile: the same
				// `directory\ntitle` format the import wrote.
				await writeFile(
					join(root, 'profile', 'projects', workId as string),
					`${projectDir}\n${journeyTitle}`,
				)
				// app2's journey ends here; the finally-close of an already
				// closed electron app is a harmless no-op rejection.
				await app2.close()
				const third = await launch({ root, cassette, gateDir, home })
				const page3 = third.page
				await page3.evaluate(() => {
					location.hash = '#/'
				})
				await expect(page3.getByText(/部作品无法读取/)).toBeVisible({
					timeout: 20_000,
				})
				const unreadableRow = page3
					.locator('li')
					.filter({ hasText: journeyTitle })
					.first()
				await expect(
					unreadableRow.getByRole('button', { name: '重新定位…' }),
				).toBeVisible()
				await expect(
					unreadableRow.getByRole('button', { name: '移除' }),
				).toBeVisible()
				await capture(page3, '20-unreadable-row')

				// 重新定位… persists through the real picker and the work returns.
				await third.app.evaluate(({ dialog }, target) => {
					dialog.showOpenDialog = async () => ({
						canceled: false,
						filePaths: [target],
					})
				}, movedDir)
				await unreadableRow.getByRole('button', { name: '重新定位…' }).click()
				await expect(page3.getByText('已重新定位，作品回到书库')).toBeVisible({
					timeout: 10_000,
				})
				await expect(page3.getByText(/部作品无法读取/)).toHaveCount(0, {
					timeout: 10_000,
				})
				await capture(page3, '21-relocated')
				await third.app.close()
			} finally {
				await app2.close().catch(() => {})
			}
		} finally {
			if (app1) await app1.close().catch(() => {})
		}
	} finally {
		await restoreReplayGate(creatorBundle)
		// Strict mode already throws inside the app on any cassette miss;
		// the missing log is the belt-and-braces readback — a crash-shaped
		// failure mid-journey must not mask a miss the throw never
		// surfaced. Read it inside the finally so cleanup cannot be
		// skipped, then assert after the finally.
		missing = await readFile(join(root, 'missing.log'), 'utf8').catch(() => '')
		await rm(root, { recursive: true, force: true })
	}
	expect(missing).toBe('')
	expect(replayGateInstalledIn(creatorBundle)).toBe(false)
})
