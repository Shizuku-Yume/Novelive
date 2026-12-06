import { copyFile, mkdir, mkdtemp, rm } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type {
	ClientFrame,
	ProductionSnapshot,
} from '@novelive/creator/contract'
import { _electron as electron, expect, test } from '@playwright/test'
import { skipOnboarding } from './support/profile'

const require = createRequire(
	new URL('../../apps/desktop/package.json', import.meta.url),
)
const workId = '8eff3372-78ab-4d75-804b-1bd609f66f49'
const fixtures = 'tests/fixtures/source/epub/synthetic'

// EPUB 插图筛选的「推荐/兜底」界面已随视觉设定工作台（task 06）退役：
// 筛选结果直接作为 source 'epub' 候选进角色组，不再分两套文案；
// 因此只跑一个迭代（旧 fallback/推荐双迭代在新界面下逐字节相同）。
test('M4 EPUB screening confirmation', async () => {
	const profile = await mkdtemp(join(tmpdir(), 'novelive-epub-confirm-'))
	try {
		const cache = join(profile, 'cache')
		await mkdir(cache, { recursive: true })
		const samples = ['character', 'scene', 'irrelevant']
		await Promise.all(
			samples.map((sample) =>
				copyFile(join(fixtures, `${sample}.png`), join(cache, `${sample}.png`)),
			),
		)
		// 视觉设定工作台快照（task06 契约）：EPUB 插图裁入的候选以
		// source 'epub' 进角色组的版本历史，筛选横幅的旧职责由准备面板承担。
		const candidates = samples.map((sample, index) => ({
			candidateIndex: index + 1,
			cachePath: `${sample}.png`,
			source: 'epub' as const,
		}))
		const snapshot: ProductionSnapshot = {
			workId,
			title: 'EPUB 插图筛选',
			phase: 'preview',
			status: 'idle',
			chapters: [],
			spend: {
				inputTokens: 0,
				outputTokens: 0,
				images: 0,
				referenceCostUsd: null,
			},
			visual: {
				cards: [
					{
						cardId: 'style',
						kind: 'style',
						status: 'final',
						firstChapter: false,
					},
					{
						cardId: 'keeper',
						kind: 'character',
						status: 'draft',
						firstChapter: true,
					},
				],
				gates: { styleFinal: true, firstChapterReady: false },
				style: {
					sourceKind: 'illustration',
					reason: '原作彩色插图，创作者没有拒绝。',
				},
				groups: [
					{
						cardId: 'keeper',
						costumeId: 'coat',
						costumeName: '旧外套',
						characterName: '守塔人',
						versions: [{ version: 1, createdAt: 1, candidates }],
					},
				],
				notes: [],
			},
		}
		skipOnboarding(profile)
		const app = await electron.launch({
			executablePath: require('electron'),
			args: ['apps/desktop', `--user-data-dir=${profile}`],
			env: { ...process.env, ELECTRON_RENDERER_URL: '', NL_REPLAY: 'strict' },
		})
		try {
			const page = await app.firstWindow()
			await expect(page.getByText('创作端已就绪')).toBeAttached()
			await app.evaluate(({ BrowserWindow, MessageChannelMain }, result) => {
				const [window] = BrowserWindow.getAllWindows()
				window.setContentSize(1280, 980)
				const { port1, port2 } = new MessageChannelMain()
				const generation = 200
				port1.on('message', ({ data }: { data: ClientFrame }) => {
					if (data.type !== 'call') return
					if (data.command === 'production.get') {
						port1.postMessage({
							type: 'result',
							generation,
							requestId: data.requestId,
							result,
						})
					} else {
						port1.postMessage({
							type: 'error',
							generation,
							requestId: data.requestId,
							error: { code: 'unsupported', message: 'Test projection' },
						})
					}
				})
				port1.start()
				window.webContents.postMessage('novelive:port', generation, [port2])
				window.webContents.send('novelive:ready', { generation })
			}, snapshot)
			await page.evaluate((id) => {
				location.hash = `/work/${id}/visual`
			}, workId)
			// 工作台把 EPUB 裁入的候选按版本列在角色组里（costume-block-<costumeId>
			// / candidate-<costumeId>-1-<index>）；单张截图保留同一证据位。
			await expect(page.getByTestId('visual-page')).toBeVisible()
			// 画风卡的来源理由（快照 style.reason）在工作台直接展示。
			await expect(
				page.getByText('原作彩色插图，创作者没有拒绝。'),
			).toBeVisible()
			// 候选组在角色卡里：工作台一次一张卡，默认画风卡——
			// 左栏选中守塔人（rail item 的卡 id 投影为 keeper）再进组。
			await page.getByTestId('visual-rail-item-keeper').click()
			await expect(page.getByTestId('character-card')).toBeVisible()
			const group = page.getByTestId('costume-block-coat')
			await expect(group).toBeVisible()
			// 候选网格是三张方案图（「在这张基础上改」区还有一张基底缩略图，
			// 不是候选）——按候选网格自己的作用域数（与 m1b-creation-ui 同式）。
			const candidatesGrid = group.locator(
				'[data-testid^="candidate-coat-"] img',
			)
			await expect(candidatesGrid).toHaveCount(3, { timeout: 15_000 })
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
			// 每张候选都有「在这张基础上改」入口（redraw 意见框 + 提交）；
			// 定稿按钮属于角色卡头。
			await expect(page.getByTestId('costume-redraw-note-coat')).toBeVisible()
			await expect(page.getByTestId('costume-redraw-submit-coat')).toBeVisible()
			await expect(page.getByTestId('card-finalize')).toBeVisible()
			const evidence = process.env.NL_EPUB_UI_EVIDENCE
			if (evidence) {
				await page.evaluate(() => document.fonts.ready)
				await page.screenshot({
					path: join(evidence, '02-epub-screening.png'),
					animations: 'disabled',
				})
			}
		} finally {
			await app.close()
		}
	} finally {
		await rm(profile, { recursive: true, force: true })
	}
})
