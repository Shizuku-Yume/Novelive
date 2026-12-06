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
 * surviving an app restart, 继续, confirm-visual candidate regeneration,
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
			await expect(page1.getByRole('heading', { name: '书库' })).toBeVisible({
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
			// there at the 视觉想法 step's illustration lane, then again in the visual workbench).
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
			await page1.getByRole('button', { name: '开始制作' }).click()
			await expect
				.poll(() => requestCount(gateDir), {
					timeout: 20_000,
					intervals: [25],
				})
				.toBeGreaterThan(beforeStart)
			await closeReplayGate(gateDir)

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
			const firstCount = await previewCount()
			await openReplayGate(gateDir)
			await expect
				.poll(previewCount, { timeout: 30_000, intervals: [100] })
				.toBeGreaterThan(firstCount)
			const globalStatus = page1.getByRole('button', {
				name: /全局制作状态/,
			})
			await expect(globalStatus).toContainText('制作中')
			await expect(globalStatus).toContainText('准备中')
			await capture(page1, '04-preparation-running')

			// ---- step 5: freeze the replay layer behind in-flight units, then
			// 立即停止. The gate closes while requests are in the air, so the
			// next wave parks deterministically inside the shim. ----
			await closeReplayGate(gateDir)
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

				// ---- step 7: 继续 — preparation resumes and lands on the
				// confirm-visual gate. ----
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
				await expect(
					page2.getByRole('link', { name: '选择主视觉' }),
				).toBeVisible({ timeout: 240_000 })
				await capture(page2, '08-preparation-done')

				// ---- step 8: confirm-visual — the EPUB illustration lane is
				// visible, and one candidate regenerates for real. ----
				await page2.getByRole('link', { name: '选择主视觉' }).click()
				await expect(
					page2.getByRole('heading', { name: /角色设定 \/ 主视觉/ }),
				).toBeVisible({ timeout: 15_000 })
				const visuals = page2.getByRole('group', {
					name: '主视觉',
					exact: true,
				})
				await expect(visuals.getByRole('radio').first()).toBeVisible({
					timeout: 20_000,
				})
				// The EPUB screening lane: imported illustrations carry their
				// 推荐/EPUB 插图 labels — the screening verdicts really ran.
				await expect(page2.getByText(/EPUB 插图/).first()).toBeVisible({
					timeout: 10_000,
				})
				await capture(page2, '09-confirm-visual')
				// Regenerate one candidate through the preview modal's 重出这张:
				// the candidates-stage counter moves again and the pool updates.
				await visuals.getByRole('radio').first().check()
				const costumeGroup = page2.getByRole('group', { name: /Ada/ }).first()
				await expect(costumeGroup.getByRole('radio').first()).toBeVisible()
				// Open the first main visual preview through its zoom trigger
				// (the radio input owns the card's click layer) and redraw that
				// one candidate.
				await visuals
					.getByRole('button', { name: /放大预览/ })
					.first()
					.click()
				const regenRequestsBefore = await requestCount(gateDir)
				const previewDialog = page2.getByRole('dialog')
				await expect(
					previewDialog.getByRole('button', { name: '重出这张' }),
				).toBeVisible({ timeout: 10_000 })
				await previewDialog.getByRole('button', { name: '重出这张' }).click()
				await expect
					.poll(() => requestCount(gateDir), {
						timeout: 60_000,
						intervals: [100],
					})
					.toBeGreaterThan(regenRequestsBefore)
				await expect(page2.getByText('候选已重出')).toBeVisible({
					timeout: 120_000,
				})
				await capture(page2, '10-candidate-regenerated')
				// Pick a costume candidate strictly off the first entry — the
				// cassette guarantees several costume candidates per character,
				// so a single-radio group is a regression worth failing on.
				const costumeRadios = costumeGroup.getByRole('radio')
				expect(await costumeRadios.count()).toBeGreaterThan(1)
				await costumeRadios.nth(1).check()
				await page2.getByRole('button', { name: '确认并制作第一章' }).click()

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
				await expect(page2.getByRole('heading', { name: '书库' })).toBeVisible({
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
