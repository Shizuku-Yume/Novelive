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
import type {
	CommandInput,
	CommandOutput,
	commands,
} from '../../packages/creator/src/contract'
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
 * surviving an app restart, 继续, the visual workbench (task 06/08: style
 * and character card finalization, a real 在这张基础上改 redraw batch,
 * the version-1 candidate pick), the first chapter, 游玩 before/after
 * publish, an editor edit while production is idle, live bible entries,
 * and finally library remove/relocate including the unreadable row.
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

async function call<K extends keyof typeof commands>(
	page: Page,
	command: K,
	input: CommandInput<K>,
): Promise<CommandOutput<K>> {
	return page.evaluate(
		({ command, input }) =>
			window.novelive.call(command as never, input as never).promise,
		{ command, input },
	) as Promise<CommandOutput<K>>
}

test.setTimeout(600_000)

/**
 * Drain the requests parked behind the closed replay gate by opening it
 * wide and waiting for the settled condition. The cassette is keyed, not
 * positional across keys, and the author burns every lane of this journey
 * fully concurrent with no gate at all (preparation pools up to 6 text
 * lanes; the costume/main-visual batches run as parallel jobs), so the
 * wide-open drain reproduces the cassette's exact key stream — the phased
 * order (preparation → style finalize → first batch → redraw → chapter
 * production) is enforced by the maintainer's own clicks, never by request
 * pacing. The gate closes again in the finally so the stop/restart honesty
 * windows keep their closed gate.
 *
 * A one-at-a-time drain (stepping `closedAt` past a single parked seq per
 * wave) is fatally wrong here: holding every follow-up while the head
 * drains parks each text-lane stream far past the 90s stream idle watchdog
 * (`models/text/stream.ts`), the watchdog aborts the replayed stream, the
 * transport layer resends the turn as a brand-new seq at the very back of
 * the held queue — where it starves again. That retry regress never
 * converges: the pre-fix failure had audit 9ba33d and painter-slots e3a8
 * ping-ponging forever with zero candidates persisted.
 */
async function drainOpen(
	gateDir: string,
	settled: () => Promise<boolean>,
	deadline: number,
	what: string,
) {
	await openReplayGate(gateDir)
	try {
		for (;;) {
			if (await settled()) return
			if (Date.now() > deadline) throw new Error(`${what}：开闸 draining 超时`)
			await delay(300)
		}
	} finally {
		await closeReplayGate(gateDir)
	}
}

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
			// 视觉想法 step (task 09): the two embedded illustrations surface in
			// the illustration lane here. Both get checked — preparation's
			// screening/crop units only run for selected illustrations, and the
			// cassette was authored with both selected (the exact choice the
			// maintainer makes for this book; an unchecked illustration would
			// drop crop requests strict replay must answer).
			const illustrations = page1
				.getByRole('group', { name: '插图参考（最多 3 张）' })
				.getByRole('checkbox')
			await expect(illustrations).toHaveCount(2)
			await illustrations.nth(0).check()
			await illustrations.nth(1).check()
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

				// ---- step 7: 继续 — preparation resumes and lands on the visual
				// workbench gate (task 06/08: the 确认点 1 confirm-visual phase is
				// dead; the workbench gate is snapshot-driven — once preparation
				// commits the cards, the production page's header links into the
				// workbench while 第一章放行门 is still closed). The cassette
				// replays the author's exact serial order: preparation settles
				// with draft cards BEFORE any costume batch draws, so the
				// maintainer-scale pacing is deterministic — drain the parked
				// preparation units in pulses behind the closed gate until the
				// gate link appears, never opening the floodgates into the
				// workbench batches. ----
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
				// Preparation converges in finitely many waves: the units are
				// concurrent in the author (preview/synthesis lanes pool up to
				// 6), so the window drains through the wide-open gate exactly
				// the way the cassette was burned (see drainOpen's comment).
				// The closing wave commits the workbench cards and nothing else
				// can park — the link must surface. The 240s budget is the old
				// step's own.
				const workbenchLink = page2.getByRole('link', {
					name: '视觉设定',
					exact: true,
				})
				await drainOpen(
					gateDir,
					() => workbenchLink.isVisible().catch(() => false),
					Date.now() + 240_000,
					'准备落定（视觉设定链接出现）',
				)
				await capture(page2, '08-preparation-done')

				// ---- step 8: the visual workbench — draft cards settle, the
				// style gate keeps costume candidates back until 定稿画风, and
				// one costume batch repaints for real through 在这张基础上改.
				// The batch lanes are concurrent in the author, so every
				// workbench window drains through drainOpen (the wide-open
				// gate); the cassette's phased order (style batch → first
				// costume batch → redraw batch, then — and only then — chapter
				// production) is enforced by the maintainer's clicks. ----
				await workbenchLink.click()
				await expect(
					page2.getByRole('heading', { name: /视觉设定/ }),
				).toBeVisible({ timeout: 15_000 })
				const styleCard = page2.getByRole('region', {
					name: '画风',
					exact: true,
				})
				const adaCard = page2
					.getByRole('region', { name: /角色 \d|Ada/ })
					.first()
				await expect(
					styleCard.getByRole('button', { name: '定稿', exact: true }),
				).toBeVisible({ timeout: 30_000 })
				await expect(adaCard).toBeVisible({ timeout: 30_000 })
				// 定稿画风卡 first — the maintainer's exact order in the
				// cassette. The finalize command awaits the style batch it
				// triggers (main visual included) before returning, so draining
				// it is only a matter of opening the gate until the card flips
				// to 已定稿 — the spec's 画风定稿才画造型候选 gate is asserted by
				// the batch appearing only now. The first costume batch then
				// draws as the same finalize's trailing effect: the snapshot
				// carries it (fire-and-forget), burning at cassette speed in the
				// same wide-open window. ----
				await styleCard
					.getByRole('button', { name: '定稿', exact: true })
					.click()
				await drainOpen(
					gateDir,
					() =>
						styleCard
							.getByText('已定稿')
							.isVisible()
							.catch(() => false),
					Date.now() + 240_000,
					'定稿画风卡（含主视觉批次落定）',
				)
				const costumeGroup = page2.getByRole('group', { name: /Ada ·/ }).first()
				await drainOpen(
					gateDir,
					async () => (await costumeGroup.locator('img').count()) >= 3,
					Date.now() + 240_000,
					'首批造型候选渲染',
				)
				// The EPUB screening lane survives into the workbench: the first
				// batch's first candidate is the costume-epub edit derived from
				// the character design's crops — the screening verdicts and the
				// crop pipeline really ran. The UI renders no provenance label,
				// but the production snapshot carries every candidate's `source`
				// (contract visualCandidateSource): the Ada group's version-1
				// candidate 1 must be the 'epub' one, and every candidate image
				// really decodes.
				const snapshot = await call(page2, 'production.get', {
					workId: workId as string,
				})
				const adaGroups =
					snapshot.visual?.groups.filter(
						(group) => group.characterName === 'Ada',
					) ?? []
				expect(adaGroups.length).toBeGreaterThan(0)
				// 每组首批（version 1）的第 1 张候选即以裁切插图为身份参考的
				// costume-epub 编辑——快照 cachePath 投影成内容寻址缓存副本
				// （session.ts workbenchDisplayCopy），来源真相只在 source 字段。
				for (const group of adaGroups) {
					const firstBatch = group.versions.find(
						(version) => version.version === 1,
					)
					expect(firstBatch).toBeTruthy()
					const epubCandidate = firstBatch?.candidates.find(
						(candidate) => candidate.candidateIndex === 1,
					)
					expect(epubCandidate?.source).toBe('epub')
				}
				const costumeImgs = costumeGroup.locator('img')
				await expect
					.poll(() =>
						costumeImgs.evaluateAll((images) =>
							images.every(
								(image) =>
									image instanceof HTMLImageElement &&
									image.complete &&
									image.naturalWidth > 0,
							),
						),
					)
					.toBe(true)
				await capture(page2, '09-confirm-visual')
				// Repaint one batch through 在这张基础上改 (the workbench's
				// redraw modal): the note is the cassette's verbatim one, the
				// count stays at the maintainer's default 2 张. The batch burns
				// for real through the wide-open gate — the request counter must
				// move, then the redrawn version settles (the group's 正在重画…
				// note is the workbench's own drawing flag, cleared only when
				// the batch lands).
				const redrawOpeners = costumeGroup.getByRole('button', {
					name: '在这张基础上改',
				})
				await expect(redrawOpeners.first()).toBeVisible({ timeout: 10_000 })
				await redrawOpeners.first().click()
				const redrawDialog = page2.getByRole('dialog')
				await redrawDialog
					.getByRole('textbox', { name: '修改意见' })
					.fill('在这张基础上改：保留构图，微调光影。')
				const regenRequestsBefore = await requestCount(gateDir)
				await redrawDialog.getByRole('button', { name: '重画' }).click()
				const redrawDeadline = Date.now() + 240_000
				let redrawMoved = false
				await drainOpen(
					gateDir,
					async () => {
						if ((await requestCount(gateDir)) > regenRequestsBefore)
							redrawMoved = true
						return (
							redrawMoved &&
							!(await costumeGroup
								.getByText('正在重画…')
								.isVisible()
								.catch(() => false))
						)
					},
					redrawDeadline,
					'在这张基础上改的重画批次落定',
				)
				await capture(page2, '10-candidate-regenerated')
				// The pick the cassette was authored with: 方案 2 of the FIRST
				// batch — the generated candidate over the EPUB default. The
				// workbench shows the newest version after the redraw, so the
				// first batch lives behind the 版本历史 picker; the pick control
				// is 用这张 (restoreVersion) and the pointer installs before the
				// chapter draw step reads it.
				// 重画落定后组内有两个版本，版本历史 picker 必定渲染；
				// 切回版本 1 再挑——作者 restoreVersion 的正是首批的 version 1。
				const versionPicker = costumeGroup.getByRole('combobox', {
					name: '版本历史',
				})
				await expect(versionPicker).toBeVisible({ timeout: 15_000 })
				await versionPicker.selectOption('1')
				const useThis = costumeGroup.getByRole('button', { name: '用这张' })
				expect(await useThis.count()).toBeGreaterThan(1)
				const useThisBefore = await useThis.count()
				await useThis.nth(1).click()
				// 生效指针落定后该张的「用这张」消失（指针所在即生效），按钮总数减一。
				await expect(useThis).toHaveCount(useThisBefore - 1, {
					timeout: 10_000,
				})
				// 定稿 Ada 的角色卡: this finalize opens 第一章放行门 for the
				// first time — chapter one starts automatically and the workbench
				// pops the stay-or-go confirm; it is not a gate, 留下 keeps the
				// maintainer on the workbench. 重画/首批批次此刻已全部落定，
				// 章节出图是唯一还在烧的车道。
				await adaCard.getByRole('button', { name: '定稿', exact: true }).click()
				const started = page2.getByRole('dialog')
				await expect(started.getByRole('button', { name: '留下' })).toBeVisible(
					{ timeout: 15_000 },
				)
				await started.getByRole('button', { name: '留下' }).click()
				// Chapter production now burns behind the closed gate; open it
				// wide — every later step replays at cassette speed.
				await openReplayGate(gateDir)
				// 确认第一章 lives on the production page header (the workbench
				// carries only the 第一章已在制作 notice) — the maintainer who
				// stayed on the workbench still walks over to production to watch
				// the chapter publish, exactly the navigation the dialog's
				// 去制作页 offers.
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
