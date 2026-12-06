import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
	_electron as electron,
	expect,
	type Page,
	test,
} from '@playwright/test'
import {
	combineCassettes,
	configuration,
	original,
} from '../fixtures/cassettes/m1b-gate/fixture'
import { skipOnboarding } from './support/profile'
import {
	closeReplayGate,
	everHeldRequests,
	heldRequests,
	installReplayGate,
	openReplayGate,
	replayedRequests,
	replayGateEnv,
	replayGateInstalledIn,
	requestCount,
	restoreReplayGate,
} from './support/replay-gate'

const require = createRequire(
	new URL('../../apps/desktop/package.json', import.meta.url),
)

const evidenceDir =
	process.env.NL_PREPARATION_CONTROL_EVIDENCE ??
	'/home/shizuku/Project/Novelive-omp-artifacts/polish-2026-12-04/evidence/task01'
const creatorBundle = join(
	import.meta.dirname,
	'../../apps/desktop/out/main/creator.js',
)

async function capture(page: Page, name: string) {
	await mkdir(evidenceDir, { recursive: true })
	await page.screenshot({
		path: join(evidenceDir, `m1b-preparation-control-${name}.png`),
		animations: 'disabled',
	})
}

function delay(ms: number) {
	const { promise, resolve } = Promise.withResolvers<void>()
	setTimeout(resolve, ms)
	return promise
}

test('M1b preparation: panel counts real stages, stop gates every model call, continue resumes to the visual gate', async () => {
	test.setTimeout(180_000)
	const root = await mkdtemp(join(tmpdir(), 'novelive-preparation-control-'))
	try {
		// A leftover shim from a crashed earlier run must not bleed into this
		// bundle: the harness restores before installing fresh.
		await restoreReplayGate(creatorBundle)
		const source = join(root, '纸船与灯火.txt')
		const projects = join(root, 'projects')
		const cassette = join(root, 'cassette')
		const gateDir = join(root, 'gate')
		await mkdir(projects, { recursive: true })
		await mkdir(cassette)
		await mkdir(gateDir)
		await writeFile(source, original)
		await combineCassettes(cassette)
		await openReplayGate(gateDir)
		skipOnboarding(join(root, 'profile'))
		await installReplayGate(creatorBundle)
		expect(replayGateInstalledIn(creatorBundle)).toBe(true)
		const app = await electron.launch({
			executablePath: require('electron'),
			args: ['apps/desktop', `--user-data-dir=${join(root, 'profile')}`],
			env: {
				...process.env,
				ELECTRON_RENDERER_URL: '',
				NL_REPLAY: 'strict',
				NL_CASSETTE_DIR: cassette,
				NL_REPLAY_DELAY_MS: '5',
				NL_E2E: '1',
				...replayGateEnv(gateDir),
			},
		})
		try {
			const page = await app.firstWindow()
			await app.evaluate(({ BrowserWindow }) => {
				BrowserWindow.getAllWindows()[0].setContentSize(1280, 860)
			})
			await expect(page.getByText('创作端已就绪')).toBeAttached()
			await page.evaluate(
				(patch) => window.novelive.call('config.update', patch).promise,
				configuration,
			)
			// Import through the same command the wizard drives; preparation does
			// not start on its own (D2) — the page's 开始制作 is the explicit start.
			const imported = await page.evaluate(
				({ folder, sourcePath }) =>
					window.novelive.call('import.file', {
						folder,
						sourcePath,
						title: '纸船与灯火',
						encoding: 'utf-8',
						references: [],
					}).promise,
				{ folder: projects, sourcePath: source },
			)
			if (imported.status !== 'ready') throw new Error('Fixture import failed')
			const workId = imported.workId
			await page.evaluate((id) => {
				location.hash = `/work/${id}/production`
			}, workId)
			await expect(page.getByRole('button', { name: '开始制作' })).toBeVisible()
			await expect(
				page.getByRole('region', { name: '制作准备' }),
			).not.toBeAttached()
			await page.getByRole('button', { name: '开始制作' }).click()

			// The preparation panel spins up with real stage names and counts.
			const panel = page.getByRole('region', { name: '制作准备' })
			await expect(panel.getByText('正在准备制作')).toBeVisible({
				timeout: 15_000,
			})
			await expect(panel.getByText('章节预读')).toBeVisible()
			// The book has two chapters: the preview stage totals 2 units, and the
			// count line is the real done/total — never a fabricated percent.
			const previewRow = panel
				.getByRole('listitem')
				.filter({ hasText: '章节预读' })
			await expect(previewRow.getByText(/\d+ \/ 2/)).toBeVisible({
				timeout: 20_000,
			})
			// The global queue word while preparation runs is 制作中 (D4).
			const globalStatus = page.getByRole('button', {
				name: /全局制作状态/,
			})
			await expect(globalStatus).toContainText('制作中')

			// Freeze preparation mid-flight: once both chapter previews are
			// verifiably dispatched (counted by the shim), the gate closes behind
			// them — in-flight units settle, everything further parks inside the
			// replay layer. Where exactly it freezes is timing-independent: the
			// candidates/screening tail alone is twenty-plus requests, so some
			// unit is always still ahead of the pipeline.
			await expect
				.poll(() => requestCount(gateDir), {
					timeout: 20_000,
					intervals: [50],
				})
				.toBeGreaterThanOrEqual(2)
			await closeReplayGate(gateDir)
			await expect
				.poll(async () => (await heldRequests(gateDir)).length, {
					timeout: 20_000,
					intervals: [50],
				})
				.toBeGreaterThan(0)
			// The in-flight units settle behind the frozen pipeline: counts keep
			// telling the truth (done/total, never beyond the real total).
			await expect(previewRow.getByText(/[012] \/ 2/)).toBeVisible()
			await capture(page, '01-preparation-running')

			await page.getByRole('button', { name: '停止准备' }).click()
			const confirm = page.getByRole('dialog')
			await expect(confirm.getByText(/中断正在进行的预读/)).toBeVisible()
			await confirm.getByRole('button', { name: '停止准备' }).click()

			// Stopped state: the panel reports 准备已停止, offers 继续准备 as the
			// page's one primary action, and the global word drops to 已停止.
			// 这条旅程在两次预读分发后就关门——综合（视觉弧之前的纯文本阶段）
			// 一行都没提交，角色卡/候选行都不存在。task06 契约修订 fx-ui §2 的
			// visualPending 投影按持久行重推导「视觉活动发生过」（state.ts
			// preparationReachedVisualStages 与 session workbenchVisual 同一
			// 边界）：停在预读/综合文本阶段的准备不算视觉活动，工作台还是空的，
			// 作品诚实落「已停止」而不是被错投成「等待视觉定稿」。
			await expect(panel).toHaveAttribute('data-tone', 'stopped', {
				timeout: 15_000,
			})
			await expect(panel.getByText('准备已停止').first()).toBeVisible()
			await expect(page.getByRole('button', { name: '继续准备' })).toBeVisible()
			await expect(globalStatus).toContainText('已停止')
			// The stop aborts in-flight work through the request signal: parked
			// requests died behind the gate instead of releasing — proof the
			// abort reached the replay transport itself.
			expect((await everHeldRequests(gateDir)).length).toBeGreaterThan(0)
			await capture(page, '02-preparation-stopped')

			// No provider request is issued while preparation is stopped — even
			// with the gate wide open underneath, the counter must not move.
			await openReplayGate(gateDir)
			await delay(1000)
			const frozenCount = await requestCount(gateDir)
			await delay(1500)
			expect(await requestCount(gateDir)).toBe(frozenCount)

			await page.getByRole('button', { name: '继续准备' }).click()
			await expect(panel.getByText('正在准备制作')).toBeVisible({
				timeout: 15_000,
			})
			await expect(globalStatus).toContainText('制作中')
			await capture(page, '03-preparation-resumed')
			// Resumption re-issues the aborted units: fresh requests appear on
			// top of the frozen stop-window count.
			await expect
				.poll(() => requestCount(gateDir), {
					timeout: 20_000,
					intervals: [50],
				})
				.toBeGreaterThan(frozenCount)

			// Preparation finishes: the visual workbench has cards waiting for
			// finalization (task 06 — confirm point 1 的三选一被工作台取代；
			// autoFinalize 默认关，作品停在草稿卡上而不是整体确认点)。
			await expect(page.getByRole('link', { name: '视觉设定' })).toBeVisible({
				timeout: 90_000,
			})
			const done = await page.evaluate(
				(id) => window.novelive.call('production.get', { workId: id }).promise,
				workId,
			)
			expect(done.preparation?.status).toBe('done')
			// task 06 相位模型：confirm-visual 相位已废止——章节行只在放行门
			// 成立时提交并当场恢复。草稿卡等定稿期间没有章节行，相位是 preview；
			// 工作台的等待状态由 visual 卡/闸门事实表达（下行断言）。
			expect(done.phase).toBe('preview')
			expect(done.visual?.cards.length).toBeGreaterThan(0)
			expect(done.visual?.gates.firstChapterReady).toBe(false)
			// Every stage the pipeline ran settled honestly — done or skipped,
			// none dangling in running/pending behind the finished state.
			for (const stage of done.preparation?.stages ?? []) {
				expect(['done', 'skipped']).toContain(stage.status)
				expect(stage.done).toBeLessThanOrEqual(stage.total)
			}
			expect(done.preparation?.stages.length).toBeGreaterThanOrEqual(2)
			// Done with real spend: the panel flips to 准备花费 with the recorded
			// token usage instead of disappearing into nothing.
			await expect(panel.getByText('准备花费')).toBeVisible()
			await capture(page, '04-preparation-done')

			// The counted log is the evidence everything stayed inside the
			// cassette: strict mode throws on any miss, which would have failed
			// preparation instead of reaching the done state asserted above.
			const counted = await replayedRequests(gateDir)
			expect(counted.length).toBeGreaterThan(4)
			expect(counted.map((line) => Number(line.split(' ')[0]))).toEqual([
				...Array(counted.length).keys(),
			])
		} finally {
			await app.close()
		}
	} finally {
		await restoreReplayGate(creatorBundle)
		await rm(root, { recursive: true, force: true })
	}
	expect(replayGateInstalledIn(creatorBundle)).toBe(false)
})
