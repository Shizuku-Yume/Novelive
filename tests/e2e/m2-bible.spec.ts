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
	bibleRevision,
	getBible,
} from '../../packages/creator/src/bible/editing'
import { Project } from '../../packages/creator/src/project'
import { createReplayFetch } from '../../packages/creator/src/replay'
import {
	synthesisFiles,
	synthesizeVolume,
} from '../../packages/creator/src/synthesis'
import {
	bibleEntryBases,
	readBible,
} from '../../packages/creator/src/synthesis/patch'
import {
	defaultWorkSettings,
	formatVersion,
	projectFiles,
} from '../../packages/format/src/model'
import {
	chapters,
	connection,
	seed as seedSynthesis,
	workId as synthesisWorkId,
	visionConnection,
} from '../fixtures/cassettes/m1a-synthesis/fixture'
import { picture } from '../fixtures/cassettes/m1b-art/fixture'
import { skipOnboarding } from './support/profile'

const require = createRequire(
	new URL('../../apps/desktop/package.json', import.meta.url),
)
const evidenceDir =
	process.env.NL_BIBLE_EVIDENCE ??
	'/home/shizuku/Project/Novelive-omp-artifacts/bible-ui-craft-2026-12-05/evidence/task03'
const scope = { level: 'series' } as const

async function capture(page: Page, name: string) {
	await mkdir(evidenceDir, { recursive: true })
	await page.screenshot({ path: join(evidenceDir, name) })
}

/**
 * Task 03 workbench contract shared by every test in this file:
 * - segmented category tabs `bible-tab-<category>` in a compact header,
 * - one primary action (`bible-conflict-cta` only while conflicts are open),
 * - overflow menu `bible-overflow-menu` carrying batch confirm + refresh,
 * - 288px index `bible-index` with rows `bible-index-row`
 *   (`data-entry-id` / `data-unreviewed` / `data-conflict`), searchable
 *   via `bible-search` (`/` shortcut),
 * - dossier `bible-dossier` with zero-jump inline `bible-editable` fields,
 * - inline conflict compare `bible-conflict-compare` with `bible-adopt-new` /
 *   `bible-keep-original`, undo toast `bible-undo-toast`,
 * - no `综合候选` machine labels and no legacy 460px modal drawer anywhere.
 */

/**
 * 干净卷：0 冲突、未核对标记安静呈现、批量标为已核对、
 * 直接编辑未核对条目即隐式确认。后端链路逐条用真实 bible.get /
 * bible.patch / bible.confirmBatch 验证，不依赖界面复述。
 */
test('M2 bible workbench: clean volume, quiet candidates, batch confirm, direct edit confirms', async () => {
	test.setTimeout(120_000)
	const root = await mkdtemp(join(tmpdir(), 'novelive-m2-bible-clean-'))
	const directory = join(root, 'fixture')
	const profile = join(root, 'profile')
	const workId = 'f947f6e9-b854-4b16-b322-6aad47eb5df8'
	const volumeId = 'v0001'
	try {
		using project = await Project.create(directory, {
			formatVersion,
			seriesId: 'fixture',
			title: '纸船设定集',
			volumeIds: [volumeId],
		})
		await project.write(projectFiles.volume(volumeId), {
			formatVersion,
			volumeId,
			title: '第一卷',
			workIds: [workId],
		})
		await project.write(projectFiles.work(volumeId, workId), {
			formatVersion,
			workId,
			title: '纸船',
			chapterIds: ['ch01', 'ch02'],
			version: 1,
			minReaderVersion: 1,
			appVersion: '0.1.0',
			language: 'zh-CN',
			settings: defaultWorkSettings(),
		})
		for (const [chapterId, paragraphId] of [
			['ch01', 'p0001'],
			['ch02', 'p0002'],
		]) {
			await project.write(
				projectFiles.chapter({ volumeId, workId, chapterId }),
				{
					formatVersion,
					chapterId,
					title: chapterId,
					sceneIds: [],
					paragraphIds: [paragraphId],
					cg: [],
				},
			)
			await project.writeFile(
				projectFiles.chapterText(chapterId),
				'小夏和小林在桥边放下纸船。\n',
			)
		}
		project.database
			.prepare(
				'INSERT INTO work (work_id, title, queue_pos, created_at) VALUES (?, ?, 0, 0)',
			)
			.run(workId, '纸船')
		// 两条未核对（candidate）+ 一条已确认角色，外加一条未核对术语：
		// 干净卷没有任何冲突，未核对安静地挂在索引行上。
		await project.write(projectFiles.character(scope, 'xia'), {
			formatVersion,
			entries: [
				{
					id: 'xia',
					name: '小夏',
					aliases: [],
					status: 'candidate',
					personality: '谨慎',
					firstSeenChapter: 'ch01',
					appearance: { description: '黑发' },
					costumes: [{ id: 'uniform', description: '旧制服' }],
				},
			],
		})
		await project.write(projectFiles.character(scope, 'lin'), {
			formatVersion,
			entries: [
				{
					id: 'lin',
					name: '小林',
					aliases: [],
					status: 'candidate',
					firstSeenChapter: 'ch02',
					costumes: [{ id: 'uniform', description: '旧制服' }],
				},
			],
		})
		await project.write(projectFiles.character(scope, 'mama'), {
			formatVersion,
			entries: [{ id: 'mama', name: '妈妈', aliases: [], status: 'confirmed' }],
		})
		await project.write(projectFiles.glossary(scope), {
			formatVersion,
			entries: [
				{
					id: 'boat',
					original: '纸船',
					written: '纸船',
					category: '物品',
					status: 'candidate',
				},
			],
		})
		const initial = await getBible(project, { workId, volumeId })
		expect(initial.conflictCount).toBe(0)
		expect(initial.unreviewedCount).toBe(3)
		expect(initial.proposals).toEqual([])
		await mkdir(join(profile, 'projects'), { recursive: true })
		await writeFile(join(profile, 'projects', workId), directory)
		skipOnboarding(profile)
		const app = await electron.launch({
			executablePath: require('electron'),
			args: ['apps/desktop', `--user-data-dir=${profile}`],
			env: {
				...process.env,
				ELECTRON_RENDERER_URL: '',
				NL_E2E: '1',
				NL_REPLAY: 'strict',
			},
		})
		try {
			const page = await app.firstWindow()
			await expect(page.getByText('创作端已就绪')).toBeAttached()
			await app.evaluate(({ BrowserWindow }) =>
				BrowserWindow.getAllWindows()[0].setContentSize(1440, 900),
			)
			await page.evaluate((id) => {
				window.location.hash = `/work/${id}/bible`
			}, workId)
			// 工作台骨架屏只在冷加载出现；数据落地后消失
			const index = page.getByTestId('bible-index')
			await expect(index).toBeVisible({ timeout: 20_000 })
			await expect(page.getByTestId('bible-skeleton')).toHaveCount(0)

			// 头部：分段分类标签 + 计数；干净卷没有冲突主操作
			await expect(page.getByTestId('bible-tab-characters')).toBeVisible()
			await expect(page.getByTestId('bible-tab-relations')).toBeVisible()
			await expect(page.getByTestId('bible-tab-locations')).toBeVisible()
			await expect(page.getByTestId('bible-tab-timeline')).toBeVisible()
			await expect(page.getByTestId('bible-tab-foreshadowing')).toBeVisible()
			await expect(page.getByTestId('bible-tab-styles')).toBeVisible()
			await expect(page.getByTestId('bible-tab-glossary')).toBeVisible()
			await expect(page.getByTestId('bible-conflict-cta')).toHaveCount(0)

			// 索引行：两条未核对安静标记，妈妈行不带未核对
			const xiaRow = index.locator('[data-testid="bible-index-row"]', {
				hasText: '小夏',
			})
			const linRow = index.locator('[data-testid="bible-index-row"]', {
				hasText: '小林',
			})
			const mamaRow = index.locator('[data-testid="bible-index-row"]', {
				hasText: '妈妈',
			})
			await expect(xiaRow).toHaveAttribute('data-entry-id', 'xia')
			await expect(xiaRow).toHaveAttribute('data-unreviewed', 'true')
			await expect(linRow).toHaveAttribute('data-unreviewed', 'true')
			await expect(mamaRow).not.toHaveAttribute('data-unreviewed', 'true')
			await expect(xiaRow.getByText('未核对', { exact: true })).toBeVisible()
			// 干净卷的未核对永远不以冲突样式出现
			await expect(xiaRow).not.toHaveAttribute('data-conflict', 'true')

			// `/` 聚焦搜索框；输入过滤索引
			await page.keyboard.press('/')
			await expect(page.getByTestId('bible-search')).toBeFocused()
			await page.keyboard.type('小林')
			await expect(linRow).toBeVisible()
			await expect(xiaRow).toHaveCount(0)
			await page.getByTestId('bible-search').fill('')
			await expect(xiaRow).toBeVisible()

			// 截止章步进器真的过滤数据：小林首次出场在第 2 章，
			// 截止调到第 1 章后她从索引消失；重置跟随最新章后回来。
			const cutoffBack = page.getByRole('button', { name: '提前一章' })
			await expect(cutoffBack).toBeVisible()
			await cutoffBack.click()
			await expect(page.getByText('截至第 1 章')).toBeVisible()
			await expect(linRow).toHaveCount(0)
			await expect(xiaRow).toBeVisible()
			// 手动调过截止章后出现重置入口，重置即恢复跟随最新章
			const cutoffReset = page.getByRole('button', { name: '重置为最新章' })
			await expect(cutoffReset).toBeVisible()
			await cutoffReset.click()
			await expect(page.getByText('截至第 2 章')).toBeVisible()
			await expect(linRow).toBeVisible()
			await expect(
				page.getByRole('button', { name: '重置为最新章' }),
			).toHaveCount(0)

			// 情境侧栏的响应式：窗口够宽时 320px 侧栏与卡片并排，
			// 窄窗口堆叠到卡片下方，Agent 面板打开时同样堆叠。
			// 几何断言用位置关系（并排 = 侧栏左缘 ≥ 卡片右缘；堆叠 = 侧栏顶缘 ≥ 卡片底缘 - 1），
			// 不依赖任何 DOM 顺序或断点像素值。
			const geometryOf = async () =>
				page.evaluate(() => {
					const asideNode = document.querySelector(
						'[data-testid="bible-dossier"] aside[aria-label="情境侧栏"]',
					)
					const card = document.querySelector(
						'[data-testid="bible-dossier"] article',
					)
					if (!asideNode || !card) return null
					const a = asideNode.getBoundingClientRect()
					const c = card.getBoundingClientRect()
					return {
						asideX: a.x,
						asideTop: a.y,
						asideWidth: a.width,
						cardRight: c.right,
						cardBottom: c.bottom,
					}
				})
			await xiaRow.click()
			const dossier = page.getByTestId('bible-dossier')
			await expect(dossier).toBeVisible()
			const aside = dossier.getByRole('complementary')
			// 1920 宽窗：档案容器足够宽，侧栏与卡片并排且宽约 320px
			await app.evaluate(({ BrowserWindow }) =>
				BrowserWindow.getAllWindows()[0].setContentSize(1920, 1080),
			)
			await expect(aside).toBeVisible()
			await expect
				.poll(async () => {
					const geometry = await geometryOf()
					if (!geometry) return 'missing'
					return geometry.asideX >= geometry.cardRight - 1
						? 'beside'
						: 'stacked'
				})
				.toBe('beside')
			const wideGeometry = await geometryOf()
			expect(wideGeometry?.asideWidth).toBeGreaterThan(280)
			expect(wideGeometry?.asideWidth).toBeLessThan(360)
			// 1280 窄窗：同一侧栏堆叠到卡片下方
			await app.evaluate(({ BrowserWindow }) =>
				BrowserWindow.getAllWindows()[0].setContentSize(1280, 900),
			)
			await expect
				.poll(async () => {
					const geometry = await geometryOf()
					if (!geometry) return 'missing'
					return geometry.asideTop >= geometry.cardBottom - 1
						? 'stacked'
						: 'beside'
				})
				.toBe('stacked')
			// 回到宽窗并打开 Agent 面板（Ctrl+J）：面板挤压/覆盖阅读区，
			// 侧栏不得藏在面板后面——必须堆叠。
			await app.evaluate(({ BrowserWindow }) =>
				BrowserWindow.getAllWindows()[0].setContentSize(1920, 1080),
			)
			await expect
				.poll(async () => {
					const geometry = await geometryOf()
					if (!geometry) return 'missing'
					return geometry.asideX >= geometry.cardRight - 1
						? 'beside'
						: 'stacked'
				})
				.toBe('beside')
			await page.keyboard.press('Control+j')
			// 等 Agent 面板真正出现再断言堆叠
			await expect(
				page.getByRole('complementary', { name: 'Novelive Agent' }),
			).toBeVisible()
			await expect
				.poll(
					async () => {
						const geometry = await geometryOf()
						if (!geometry) return 'missing'
						return geometry.asideTop >= geometry.cardBottom - 1
							? 'stacked'
							: 'beside'
					},
					{ timeout: 10_000 },
				)
				.toBe('stacked')
			await page.keyboard.press('Control+j')
			// 回到测试的基准窗口尺寸，继续后续编辑流程
			await app.evaluate(({ BrowserWindow }) =>
				BrowserWindow.getAllWindows()[0].setContentSize(1440, 900),
			)
			// 直接编辑未核对条目：零跳转内联编辑，保存即隐式确认（后端落 confirmed）
			await xiaRow.click()
			await expect(dossier).toBeVisible()
			const personality = dossier.locator('[data-testid="bible-editable"]', {
				hasText: '谨慎',
			})
			await personality.click()
			const input = dossier.getByTestId('bible-editable-input')
			await expect(input).toBeFocused()
			await input.fill('沉稳而谨慎')
			await input.blur()
			await expect(dossier.getByTestId('bible-saved-indicator')).toBeVisible()
			await expect(dossier.getByText('沉稳而谨慎')).toBeVisible()
			// 隐式确认：行上的未核对标记消失
			await expect(xiaRow).not.toHaveAttribute('data-unreviewed', 'true')
			expect(
				(await project.read(projectFiles.character(scope, 'xia'))).entries[0],
			).toMatchObject({ personality: '沉稳而谨慎', status: 'confirmed' })

			// Esc 取消：编辑「说话方式」（空字段，幽灵占位），输入后按 Esc——
			// 草稿丢弃、后端不变、字段回到空占位。
			const speech = dossier.locator(
				'[data-testid="bible-editable"][data-field="speech"]',
			)
			// 幽灵占位：空字段渲染「点击补充…」提示而不是裸铅笔或空白
			await expect(speech).toContainText('点击补充')
			await speech.click()
			const speechInput = dossier.getByTestId('bible-editable-input')
			await expect(speechInput).toBeFocused()
			await speechInput.fill('语速偏慢')
			await page.keyboard.press('Escape')
			await expect(speechInput).toHaveCount(0)
			expect(
				(await project.read(projectFiles.character(scope, 'xia'))).entries[0]
					.speech,
			).toBeUndefined()
			// 取消后字段仍是幽灵占位（没有保存出半句草稿）
			await expect(speech).toContainText('点击补充')

			// Ctrl+Enter 保存：与失焦保存等价——幽灵占位字段写入正式内容
			await speech.click()
			await expect(dossier.getByTestId('bible-editable-input')).toBeFocused()
			await dossier.getByTestId('bible-editable-input').fill('语速偏慢，短句')
			await page.keyboard.press('Control+Enter')
			// 保存后编辑态退出、内容落盘（保存中转瞬即逝，落定后短暂「已保存」）
			await expect(dossier.getByTestId('bible-editable-input')).toHaveCount(0)
			await expect(
				dossier
					.locator('[data-testid="bible-editable"][data-field="speech"]')
					.filter({ hasText: '语速偏慢，短句' }),
			).toBeVisible()
			expect(
				(await project.read(projectFiles.character(scope, 'xia'))).entries[0]
					.speech,
			).toBe('语速偏慢，短句')

			// 「已保存」指示在保存落定后点亮（保存链路必经「保存中…」中间态，
			// 转瞬即逝的中间态本身不作时序断言；性格与说话方式两处指示可同屏，
			// 断最新一次保存所在的那处即可）。
			await expect(
				dossier
					.locator('[data-testid="bible-editable"][data-field="speech"]')
					.getByTestId('bible-saved-indicator'),
			).toBeVisible()

			// 过期版本冲突：他处先改了设定集（真实 bible.patch IPC），
			// 本地编辑框里的草稿再保存时撞上 stale_revision——
			// 草稿不丢、行内给出「载入最新」恢复入口。
			const identity = dossier.locator(
				'[data-testid="bible-editable"][data-field="identity"]',
			)
			await identity.click()
			const identityInput = dossier.getByTestId('bible-editable-input')
			await expect(identityInput).toBeFocused()
			await identityInput.fill('桥边看守人')
			// 编辑框开着的时候，外部经真实 IPC 改了同一条目（修订号推进），
			// 并且在同一个 JS 任务里立刻失焦——bible.changed 的重载事件
			// 是宏任务，不可能插进任务内，因此失焦保存用的必然还是打开时的
			// 旧修订号：后端稳定返回 stale_revision（无竞态）。
			await page.evaluate(async (id) => {
				const bible = (await window.novelive.call('bible.get', {
					workId: id,
					volumeId: 'v0001',
				}).promise) as { revision: string }
				await window.novelive.call('bible.patch', {
					workId: id,
					volumeId: 'v0001',
					category: 'characters',
					entryId: 'xia',
					expectedRevision: bible.revision,
					changes: { personality: '外部改动' },
				}).promise
				document
					.querySelector<HTMLTextAreaElement>(
						'[data-testid="bible-editable-input"]',
					)
					?.blur()
			}, workId)
			// 行内过期恢复：草稿留在编辑框，「载入最新」入口出现
			await expect(
				dossier.getByRole('button', { name: '载入最新' }),
			).toBeVisible({ timeout: 10_000 })
			// 草稿内容未丢
			await expect(dossier.getByTestId('bible-editable-input')).toHaveValue(
				'桥边看守人',
			)
			// 收拾残局：Esc 放弃这次草稿（先聚焦回编辑框——Esc 取消监听在
			// 编辑框自身的按键上），不污染后续批量核对流程
			await dossier.getByTestId('bible-editable-input').focus()
			await page.keyboard.press('Escape')
			await expect(dossier.getByTestId('bible-editable-input')).toHaveCount(0)

			// 批量核对：⋯ 溢出菜单承载「本类全部标为已核对」与「全部标为已核对」
			await page.getByTestId('bible-overflow-menu').click()
			const categoryConfirm = page.getByTestId('bible-confirm-batch-category')
			const allConfirm = page.getByTestId('bible-confirm-batch-all')
			await expect(categoryConfirm).toBeVisible()
			await expect(allConfirm).toBeVisible()
			await categoryConfirm.click()
			// 本类（角色）核对完成：小林行的未核对消失，术语类的纸船仍在
			await expect(linRow).not.toHaveAttribute('data-unreviewed', 'true')
			await expect(linRow.getByText('未核对', { exact: true })).toHaveCount(0)
			await page.getByTestId('bible-tab-glossary').click()
			const boatRow = index.locator('[data-testid="bible-index-row"]', {
				hasText: '纸船',
			})
			await expect(boatRow).toHaveAttribute('data-unreviewed', 'true')
			// 「全部标为已核对」清掉剩余分类
			await page.getByTestId('bible-overflow-menu').click()
			await page.getByTestId('bible-confirm-batch-all').click()
			await expect(boatRow).not.toHaveAttribute('data-unreviewed', 'true')
			await expect(index.getByText('未核对', { exact: true })).toHaveCount(0)
			const after = await getBible(project, { workId, volumeId })
			expect(after.unreviewedCount).toBe(0)
			expect(
				(await project.read(projectFiles.glossary(scope))).entries[0].status,
			).toBe('confirmed')

			// 全程无机器原始标签、无 460px 抽屉
			await expect(page.getByText(/综合候选/)).toHaveCount(0)
			await expect(
				page.getByRole('dialog', { name: '候选与冲突' }),
			).toHaveCount(0)

			// 缺失卷错误路径：?volume= 指向工程里不存在的卷时，
			// 页面如实上屏 not_found（而不是白屏或静默回退），
			// 卷切换器保持在请求的那一卷上。
			await page.evaluate((id) => {
				window.location.hash = `/work/${id}/bible?volume=v0002`
			}, workId)
			await expect(page.getByRole('alert')).toContainText(
				'工程中找不到这部作品或卷',
				{ timeout: 15_000 },
			)
			await expect(page.getByRole('combobox', { name: '切换卷' })).toHaveValue(
				'v0002',
			)
			// 切回真实卷：页面恢复正常（错误不是终态）
			await page
				.getByRole('combobox', { name: '切换卷' })
				.selectOption(volumeId)
			await expect(index).toBeVisible({ timeout: 15_000 })
			await expect(page.getByRole('alert')).toHaveCount(0)

			// 原生滚动条扫描：全页面任何滚动容器都不许露系统滚动条
			// （滚动一律走 ScrollArea/OverlayScrollbar 的覆盖式滚动条）。
			const nativeScrollbars = await page.evaluate(
				() =>
					[...document.querySelectorAll<HTMLElement>('*')].filter(
						(el) =>
							el.scrollHeight > el.clientHeight + 1 &&
							['auto', 'scroll'].includes(getComputedStyle(el).overflowY) &&
							getComputedStyle(el).scrollbarWidth !== 'none' &&
							getComputedStyle(el, '::-webkit-scrollbar').display !== 'none',
					).length,
			)
			expect(nativeScrollbars).toBe(0)
		} finally {
			await app.close()
		}
	} finally {
		await rm(root, { recursive: true, force: true })
	}
})

/**
 * 批量核对跳过冲突条目并如实报告：同卷里共存「普通未核对候选」
 * 与「带冲突标记的候选」。一次批量确认只提升无冲突候选，
 * 冲突条目原样跳过，结果提示说明跳过数量。
 */
test('M2 bible workbench: batch confirm skips conflicted entries and reports', async () => {
	test.setTimeout(120_000)
	const root = await mkdtemp(join(tmpdir(), 'novelive-m2-bible-batchskip-'))
	const directory = join(root, 'fixture')
	const profile = join(root, 'profile')
	const workId = 'b2c3d4e5-f6a7-4b8c-9d0e-1f2a3b4c5d6e'
	const volumeId = 'v0001'
	try {
		using project = await Project.create(directory, {
			formatVersion,
			seriesId: 'fixture',
			title: '纸船设定集',
			volumeIds: [volumeId],
		})
		await project.write(projectFiles.volume(volumeId), {
			formatVersion,
			volumeId,
			title: '第一卷',
			workIds: [workId],
		})
		await project.write(projectFiles.work(volumeId, workId), {
			formatVersion,
			workId,
			title: '纸船',
			chapterIds: ['ch01'],
			version: 1,
			minReaderVersion: 1,
			appVersion: '0.1.0',
			language: 'zh-CN',
			settings: defaultWorkSettings(),
		})
		await project.write(
			projectFiles.chapter({ volumeId, workId, chapterId: 'ch01' }),
			{
				formatVersion,
				chapterId: 'ch01',
				title: 'ch01',
				sceneIds: [],
				paragraphIds: ['p0001'],
				cg: [],
			},
		)
		await project.writeFile(
			projectFiles.chapterText('ch01'),
			'小夏和小林在桥边放下纸船。\n',
		)
		project.database
			.prepare(
				'INSERT INTO work (work_id, title, queue_pos, created_at) VALUES (?, ?, 0, 0)',
			)
			.run(workId, '纸船')
		// 小夏：普通未核对候选（批量确认会提升）；
		// 小林：带 conflict 标记的隔离候选（批量确认必须跳过）——
		// 这正是综合写出的冲突影子候选的后端形态，无需模型参与。
		await project.write(projectFiles.character(scope, 'xia'), {
			formatVersion,
			entries: [{ id: 'xia', name: '小夏', aliases: [], status: 'candidate' }],
		})
		await project.write(projectFiles.character(scope, 'lin'), {
			formatVersion,
			entries: [
				{
					id: 'lin',
					name: '小林',
					aliases: [],
					status: 'candidate',
					conflict: '与已确认版本冲突',
				},
			],
		})
		const initial = await getBible(project, { workId, volumeId })
		expect(initial.unreviewedCount).toBe(1)
		expect(initial.conflictCount).toBe(1)
		await mkdir(join(profile, 'projects'), { recursive: true })
		await writeFile(join(profile, 'projects', workId), directory)
		skipOnboarding(profile)
		const app = await electron.launch({
			executablePath: require('electron'),
			args: ['apps/desktop', `--user-data-dir=${profile}`],
			env: {
				...process.env,
				ELECTRON_RENDERER_URL: '',
				NL_E2E: '1',
				NL_REPLAY: 'strict',
			},
		})
		try {
			const page = await app.firstWindow()
			await expect(page.getByText('创作端已就绪')).toBeAttached()
			await app.evaluate(({ BrowserWindow }) =>
				BrowserWindow.getAllWindows()[0].setContentSize(1440, 900),
			)
			await page.evaluate((id) => {
				window.location.hash = `/work/${id}/bible`
			}, workId)
			const index = page.getByTestId('bible-index')
			await expect(index).toBeVisible({ timeout: 20_000 })

			// 批量确认本类：小夏提升、小林跳过，结果提示两个数字都在
			await page.getByTestId('bible-overflow-menu').click()
			await page.getByTestId('bible-confirm-batch-category').click()
			// 跳过报告如实上屏：确认 1 条、1 条有冲突未动
			await expect(
				page.getByRole('status').filter({ hasText: '已确认 1 条' }),
			).toBeVisible({ timeout: 10_000 })
			await expect(
				page.getByRole('status').filter({ hasText: '1 条有冲突未动' }),
			).toBeVisible()
			// 后端落定：小夏 confirmed，小林仍是 candidate（冲突标记原样保留）
			await expect
				.poll(
					async () =>
						(await project.read(projectFiles.character(scope, 'xia')))
							.entries[0].status,
				)
				.toBe('confirmed')
			const linAfter = await project.read(projectFiles.character(scope, 'lin'))
			expect(linAfter.entries[0].status).toBe('candidate')
			expect(linAfter.entries[0].conflict).toBe('与已确认版本冲突')
			// 界面如实：小夏行的未核对消失，小林的还在
			const xiaRow = index.locator('[data-testid="bible-index-row"]', {
				hasText: '小夏',
			})
			const linRow = index.locator('[data-testid="bible-index-row"]', {
				hasText: '小林',
			})
			await expect(xiaRow).not.toHaveAttribute('data-unreviewed', 'true')
			// 小林的未核对标记原样保留——冲突条目绝不因批量核对变成已核对
			await expect(linRow).toHaveAttribute('data-unreviewed', 'true')
			// 后端口径复核：未核对清零，冲突仍然挂在小林身上
			const bibleAfter = await getBible(project, { workId, volumeId })
			expect(bibleAfter.unreviewedCount).toBe(0)
			expect(bibleAfter.conflictCount).toBe(1)
		} finally {
			await app.close()
		}
	} finally {
		await rm(root, { recursive: true, force: true })
	}
})

/**
 * 真实冲突：综合产出与已确认条目冲突，内联差异对照就地展开，
 * 采用新值乐观移除冲突块；保留原值弹出 6 秒可撤销提示；
 * J/K 在两条共存冲突间前后移动焦点；全部冲突跳转条 1 击跨类直达；
 * 差异片段高亮与「已确认（原值）/ 新提取」栏标签如实呈现；
 * 添加理由立即结算拒绝并把理由写入 proposal feedback。
 * 冲突只来自后端 conflict-only 桥接。
 */
test('M2 bible workbench: genuine conflict resolves inline with optimistic update and undo', async () => {
	test.setTimeout(150_000)
	const root = await mkdtemp(join(tmpdir(), 'novelive-m2-bible-conflict-'))
	const directory = join(root, 'project')
	const profile = join(root, 'profile')
	const workId = synthesisWorkId
	try {
		await seedSynthesis(directory)
		using project = await Project.open(directory)
		const synthesis = await synthesizeVolume(project, 'v1', chapters, {
			connection,
			// Crop-bearing cards need the vision connection exactly like the
			// production wiring: without it Ada's crop-bearing unit degrades to a
			// typed failure instead of reaching the cassette.
			visionConnection,
			language: 'en',
			fetch: createReplayFetch({
				mode: 'strict',
				directory: 'tests/fixtures/cassettes/m1a-synthesis',
				async fetch() {
					throw new Error('Network forbidden')
				},
			}),
		})
		// 把卡带的综合改写为确定的冲突集：对已确认角色 Ada 的改名冲突、
		// 一个术语写法冲突。桥接发生在 bible.get——持久化综合结果文件即可。
		const bible = await readBible(project)
		const ada = bible.character.find((entry) => entry.id === 'ada')
		if (!ada) throw new Error('Seeded bible is missing the confirmed character')
		const rename = {
			kind: 'character',
			op: 'update',
			entry: {
				...ada,
				name: 'Ava',
				status: 'candidate',
				conflict: 'Proposed fields differ from the confirmed entry',
			},
		} as (typeof synthesis.conflicts)[number]
		synthesis.conflicts = [rename]
		const tower = bible.glossary.find((entry) => entry.id === 'tower')
		if (!tower) throw new Error('Seeded bible is missing the glossary term')
		synthesis.glossaryConflicts = [
			{ ...tower, written: 'Ink Tower', conflict: 'Term conflict' },
		]
		synthesis.bibleRevision = bibleRevision(bible)
		synthesis.bibleBase = bibleEntryBases(bible)
		synthesis.baseVersion = 1
		await project.write(synthesisFiles('v1').result, synthesis)
		await project.write(projectFiles.volume('v1'), {
			formatVersion,
			volumeId: 'v1',
			title: 'Synthesized volume',
			workIds: [workId],
		})
		await project.write(projectFiles.work('v1', workId), {
			formatVersion,
			workId,
			title: 'Synthesized work',
			chapterIds: chapters,
			version: 0,
			minReaderVersion: 1,
			appVersion: '0.1.0',
			language: 'en',
			settings: defaultWorkSettings(),
		})
		for (const chapterId of chapters) {
			await project.write(
				projectFiles.chapter({ volumeId: 'v1', workId, chapterId }),
				{
					formatVersion,
					chapterId,
					title: chapterId,
					sceneIds: [],
					paragraphIds: ['p0001'],
					cg: [],
				},
			)
			await project.writeFile(
				projectFiles.chapterText(chapterId),
				'Ada visits Paper Tower.\n',
			)
		}
		await mkdir(join(profile, 'projects'), { recursive: true })
		await writeFile(join(profile, 'projects', workId), directory)
		skipOnboarding(profile)
		const app = await electron.launch({
			executablePath: require('electron'),
			args: ['apps/desktop', `--user-data-dir=${profile}`],
			env: {
				...process.env,
				ELECTRON_RENDERER_URL: '',
				NL_E2E: '1',
				NL_REPLAY: 'strict',
			},
		})
		try {
			const page = await app.firstWindow()
			await expect(page.getByText('创作端已就绪')).toBeAttached()
			await app.evaluate(({ BrowserWindow }) =>
				BrowserWindow.getAllWindows()[0].setContentSize(1440, 900),
			)
			await page.evaluate((id) => {
				window.location.hash = `/work/${id}/bible?volume=v1`
			}, workId)
			const index = page.getByTestId('bible-index')
			await expect(index).toBeVisible({ timeout: 20_000 })

			// 头部主操作：N 处冲突待处理，点击跳到第一个冲突
			const cta = page.getByTestId('bible-conflict-cta')
			await expect(cta).toBeVisible()
			await expect(cta).toContainText(/2|两/)
			// 冲突行在索引里带 data-conflict 分组标记
			const adaRow = index.locator('[data-testid="bible-index-row"]', {
				hasText: 'Ada',
			})
			await expect(adaRow).toHaveAttribute('data-conflict', 'true')
			await cta.click()

			// J/K 在两条共存冲突间移动键盘审阅焦点（data-conflict-key + data-focused 为凭）。
			// 冲突排序：分类页签顺序（characters 先于 glossary）——Ada 在前、Paper Tower 在后。
			const dossier = page.getByTestId('bible-dossier')
			// 当前键盘审阅聚焦的冲突 key（导航/负向/顺移断言共用）
			const focusedKey = async () =>
				page.evaluate(
					() =>
						document.querySelector<HTMLElement>(
							'[data-testid="bible-conflict-compare"][data-focused]',
						)?.dataset.conflictKey ?? null,
				)
			// CTA 已聚焦第一条（Ada 改名）；J 移向第二条（术语），K 回到第一条
			const adaFocusKey = await focusedKey()
			expect(adaFocusKey).not.toBeNull()
			expect(adaFocusKey).toContain('/character/ada')
			await page.keyboard.press('j')
			await expect.poll(focusedKey).toContain('/glossary/tower')
			await page.keyboard.press('k')
			await expect.poll(focusedKey).toBe(adaFocusKey)
			// 环绕：在第一条上按 K 绕到最后一条（术语），再按 J 绕回第一条
			await page.keyboard.press('k')
			await expect.poll(focusedKey).toContain('/glossary/tower')
			await page.keyboard.press('j')
			await expect.poll(focusedKey).toBe(adaFocusKey)

			// 负向：在搜索框输入时 J/K/A/R 一律不触发——焦点不移动、冲突不处置
			const search = page.getByTestId('bible-search')
			await search.click()
			for (const key of ['j', 'k', 'a', 'r']) await page.keyboard.press(key)
			expect(await focusedKey()).toBe(adaFocusKey)
			// 字母如实成为搜索词（未被快捷键劫持），两条冲突也都还在
			expect(await search.inputValue()).toBe('jkar')
			await expect(cta).toContainText(/2|两/)
			await search.fill('')
			await search.blur()

			// 负向：在编辑态 textarea 内输入时快捷键同样被忽略
			await adaRow.click()
			const dossierEditable = dossier
				.locator('[data-testid="bible-editable"]')
				.first()
			await expect(dossierEditable).toBeVisible()
			await dossierEditable.click()
			const editingInput = dossier.getByTestId('bible-editable-input')
			await expect(editingInput).toBeFocused()
			for (const key of ['j', 'k', 'a', 'r']) await page.keyboard.press(key)
			// 快捷键字母如实落入草稿（未被劫持成冲突快捷键），冲突焦点没动
			expect((await editingInput.inputValue()).endsWith('jkar')).toBe(true)
			expect(await focusedKey()).toBe(adaFocusKey)
			await page.keyboard.press('Escape')
			// Esc 取消编辑：回到未编辑态且原文未变
			await expect(editingInput).toHaveCount(0)

			// 内联冲突对照：已确认（原值）vs 新提取并排，绝不是原始机器标签
			const compare = dossier.getByTestId('bible-conflict-compare').first()
			await expect(compare).toBeVisible()
			await expect(compare).toContainText('Ada')
			await expect(compare).toContainText('Ava')
			await expect(compare.getByTestId('bible-adopt-new')).toBeVisible()
			await expect(compare.getByTestId('bible-keep-original')).toBeVisible()
			// 并排两栏的标签如实呈现：左「已确认（原值）」、右「新提取」
			await expect(
				compare.getByText('已确认（原值）', { exact: true }),
			).toBeVisible()
			await expect(compare.getByText('新提取', { exact: true })).toBeVisible()
			// 差异片段高亮：改名 Ada→Ava 的 diff 在两侧各产生高亮跨度
			// （原值侧 removed 高亮含 'd'，新提取侧 added 高亮含 'v'）——
			// 若实现退化为纯文本拼接，这些高亮类名就不存在。
			const highlightCounts = await compare.evaluate((node) => {
				const hit = (cls: string) =>
					[...node.querySelectorAll(`[class*="${cls}"]`)].map(
						(el) => el.textContent,
					)
				return {
					removed: hit('conflictDiffRemoved'),
					added: hit('conflictDiffAdded'),
				}
			})
			expect(highlightCounts.removed.length).toBeGreaterThan(0)
			expect(highlightCounts.added.length).toBeGreaterThan(0)
			expect(highlightCounts.removed.join('')).toContain('d')
			expect(highlightCounts.added.join('')).toContain('v')
			// 拒绝理由输入框不再常驻
			await expect(page.getByRole('textbox', { name: '拒绝理由' })).toHaveCount(
				0,
			)

			// 冲突态视觉证据：对照块在屏时截取暗色 1440×900 与 1920×1080。
			// 先显式切到暗色主题（默认跟随系统，headless 下不确定），
			// 截图不改变任何状态，拍完回到原尺寸继续处置流程。
			await page.getByRole('button', { name: '暗色', exact: true }).click()
			await expect
				.poll(() => page.evaluate(() => document.documentElement.dataset.theme))
				.toBe('dark')
			await capture(page, 'bible-conflict-dark-1440x900.png')
			await app.evaluate(({ BrowserWindow }) =>
				BrowserWindow.getAllWindows()[0].setContentSize(1920, 1080),
			)
			await expect(compare).toBeVisible()
			await capture(page, 'bible-conflict-dark-1920x1080.png')
			// 亮色同样留证：对照块的差异高亮在两个主题下都要可读
			await page.getByRole('button', { name: '亮色', exact: true }).click()
			await expect
				.poll(() => page.evaluate(() => document.documentElement.dataset.theme))
				.toBe('light')
			await capture(page, 'bible-conflict-light-1920x1080.png')
			await app.evaluate(({ BrowserWindow }) =>
				BrowserWindow.getAllWindows()[0].setContentSize(1440, 900),
			)
			await expect(compare).toBeVisible()
			await capture(page, 'bible-conflict-light-1440x900.png')
			// 回到暗色与基准尺寸，继续处置流程
			await page.getByRole('button', { name: '暗色', exact: true }).click()
			await expect
				.poll(() => page.evaluate(() => document.documentElement.dataset.theme))
				.toBe('dark')

			// 采用新值（A 快捷键）：乐观更新——冲突块立即消失，后端落 Ava
			await page.keyboard.press('a')
			await expect(compare).toHaveCount(0)
			await expect
				.poll(async () =>
					(
						await project.read(projectFiles.character(scope, 'ada'))
					).entries[0].name.toString(),
				)
				.toBe('Ava')
			expect(
				(await project.read(projectFiles.character(scope, 'ada'))).entries[0]
					.status,
			).toBe('confirmed')

			// 剩余术语冲突：CTA 计数递减
			await expect(cta).toContainText('1')
			// 全部冲突跳转条：非本类冲突 1 击可达——不点页签、不点索引行，
			// 直接点跳转条里的条目名即切到术语分类并聚焦该冲突。
			// （当前分类已是 glossary 时跳转条不一定渲染本条，先切回角色页签制造跨类场景。）
			await page.getByTestId('bible-tab-characters').click()
			const jumpBar = page.getByText('全部冲突', { exact: true })
			await expect(jumpBar).toBeVisible()
			const jumpButton = page
				.getByRole('button', { name: /Paper Tower/ })
				.first()
			await expect(jumpButton).toBeVisible()
			await jumpButton.click()
			// 1 击直达：页签切到术语、对照块就地呈现
			await expect(page.getByTestId('bible-tab-glossary')).toHaveAttribute(
				'aria-selected',
				'true',
			)
			const termCompare = dossier.getByTestId('bible-conflict-compare').first()
			await expect(termCompare).toBeVisible()
			await expect(termCompare).toContainText('Paper Tower')
			// 处置后键盘焦点已顺移到这条后继冲突：对照块带 data-focused
			await expect(termCompare).toHaveAttribute('data-focused', 'true')
			await expect(termCompare).toContainText('Ink Tower')
			// 术语对照的栏标签与字段标签（作品写法）同样如实呈现
			await expect(
				termCompare.getByText('已确认（原值）', { exact: true }),
			).toBeVisible()
			await expect(
				termCompare.getByText('新提取', { exact: true }),
			).toBeVisible()

			// 保留原值（R 快捷键）：乐观隐藏 + 6 秒撤销提示
			await page.keyboard.press('r')
			await expect(termCompare).toHaveCount(0)
			const undoToast = page
				.getByRole('status')
				.filter({ hasText: '已保留原值' })
			await expect(undoToast).toBeVisible()
			// 撤销：冲突从未真正提交，原样回到对照
			await undoToast.getByRole('button', { name: '撤销' }).click()
			await expect(
				dossier.getByTestId('bible-conflict-compare').first(),
			).toBeVisible()
			expect(
				(await project.read(projectFiles.glossary(scope))).entries[0].written,
			).toBe('Paper Tower')
			// 撤销恢复了冲突但键盘焦点已顺移清空：J 重新聚焦到这条唯一的冲突
			await page.keyboard.press('j')
			// 再次保留原值：这次走「添加理由」——理由输入框只在提示里按需展开，
			// 提交即提前结算拒绝（不等 6 秒倒计时），理由写入 proposal feedback。
			await page.keyboard.press('r')
			const reasonToast = page
				.getByRole('status')
				.filter({ hasText: '已保留原值' })
			await expect(reasonToast).toBeVisible()
			await expect(dossier.getByTestId('bible-conflict-compare')).toHaveCount(0)
			await reasonToast.getByRole('button', { name: '添加理由' }).click()
			const reasonInput = reasonToast.getByRole('textbox', { name: '拒绝理由' })
			await expect(reasonInput).toBeFocused()
			await reasonInput.fill('译名沿用旧版')
			await reasonToast.getByRole('button', { name: '保存理由' }).click()
			// 立即结算：拒绝与理由落库，倒计时不再等待；写法保持原值
			await expect
				.poll(
					() =>
						(
							project.database
								.prepare(
									"SELECT feedback FROM proposal WHERE kind = 'glossary' AND status = 'rejected' ORDER BY resolved_at DESC LIMIT 1",
								)
								.get() as { feedback: string | null } | undefined
						)?.feedback,
					{ timeout: 10_000 },
				)
				.toBe('译名沿用旧版')
			// 提示条在结算后离场（不再挂在屏幕上假装还能撤销）
			await expect(
				page.getByRole('status').filter({ hasText: '已保留原值' }),
			).toHaveCount(0, { timeout: 10_000 })
			expect(
				(await project.read(projectFiles.glossary(scope))).entries[0].written,
			).toBe('Paper Tower')
			// 拒绝落定后冲突不复活：索引与对照都不再出现它
			await expect(dossier.getByTestId('bible-conflict-compare')).toHaveCount(0)

			// 全部冲突处置完毕：主操作退场，索引不再带冲突标记
			await expect(cta).toHaveCount(0)
			await expect(
				index.locator('[data-testid="bible-index-row"][data-conflict="true"]'),
			).toHaveCount(0)
			// 永不渲染机器原始标签；没有 460px 抽屉
			await expect(page.getByText(/综合候选/)).toHaveCount(0)
			await expect(
				page.getByRole('dialog', { name: '候选与冲突' }),
			).toHaveCount(0)
		} finally {
			await app.close()
		}
	} finally {
		await rm(root, { recursive: true, force: true })
	}
})

/**
 * 视觉证据：暗色 + 亮色，1440×900 与 1920×1080 四张全宽工作台截图，
 * 档案是填满字段与真实图片的 populated 状态（已确认角色带造型表情缩略图、
 * 称呼、已知事实、出场位置）。冲突态证据在冲突用例里截取。
 * 截图前先把主题写进配置（界面如实即时应用）。
 */
test('M2 bible workbench: dark and light evidence screenshots at 1440x900 and 1920x1080', async () => {
	test.setTimeout(120_000)
	const root = await mkdtemp(join(tmpdir(), 'novelive-m2-bible-shots-'))
	const directory = join(root, 'fixture')
	const profile = join(root, 'profile')
	const workId = 'f947f6e9-b854-4b16-b322-6aad47eb5df8'
	const volumeId = 'v0001'
	try {
		using project = await Project.create(directory, {
			formatVersion,
			seriesId: 'fixture',
			title: '纸船设定集',
			volumeIds: [volumeId],
		})
		await project.write(projectFiles.volume(volumeId), {
			formatVersion,
			volumeId,
			title: '第一卷',
			workIds: [workId],
		})
		await project.write(projectFiles.work(volumeId, workId), {
			formatVersion,
			workId,
			title: '纸船',
			chapterIds: ['ch01'],
			version: 1,
			minReaderVersion: 1,
			appVersion: '0.1.0',
			language: 'zh-CN',
			settings: defaultWorkSettings(),
		})
		await project.write(
			projectFiles.chapter({ volumeId, workId, chapterId: 'ch01' }),
			{
				formatVersion,
				chapterId: 'ch01',
				title: 'ch01',
				sceneIds: [],
				paragraphIds: ['p0001'],
				cg: [],
			},
		)
		await project.writeFile(
			projectFiles.chapterText('ch01'),
			'小夏和小林在桥边放下纸船。\n',
		)
		project.database
			.prepare(
				'INSERT INTO work (work_id, title, queue_pos, created_at) VALUES (?, ?, 0, 0)',
			)
			.run(workId, '纸船')
		await project.write(projectFiles.character(scope, 'xia'), {
			formatVersion,
			entries: [
				{
					id: 'xia',
					name: '小夏',
					aliases: ['夏夏'],
					status: 'confirmed',
					major: true,
					personality: '谨慎而细腻，遇事先观察再行动',
					identity: '桥边长大的少女',
					speech: '语速偏慢，常用短句',
					firstSeenChapter: 'ch01',
					appearance: {
						description: '黑发，扎低马尾，常戴旧蓝围巾',
						anchorFeatures: ['旧蓝围巾', '左眼角泪痣'],
					},
					costumes: [{ id: 'uniform', description: '旧制服' }],
					expressions: [{ id: 'neutral', description: '平静' }],
					addresses: [{ speakerId: 'lin', name: '小林哥' }],
					knows: [{ chapterId: 'ch01', fact: '桥墩第三根木头是松的' }],
				},
			],
		})
		await project.write(projectFiles.character(scope, 'lin'), {
			formatVersion,
			entries: [
				{
					id: 'lin',
					name: '小林',
					aliases: [],
					status: 'confirmed',
					costumes: [{ id: 'uniform', description: '旧制服' }],
				},
			],
		})
		await project.write(projectFiles.location(scope, 'bridge'), {
			formatVersion,
			entries: [
				{
					id: 'bridge',
					name: '桥边',
					description: '河上的旧木桥',
					status: 'confirmed',
				},
			],
		})
		await project.write(projectFiles.glossary(scope), {
			formatVersion,
			entries: [
				{
					id: 'boat',
					original: '纸船',
					written: '纸船',
					category: '物品',
					status: 'candidate',
				},
			],
		})
		// 真实图片素材：基准肖像 + 表情图，让 dossier 侧栏的缩略图不是空占位。
		// 与 m2-bible-tools 同一条 fixture 管线（本地生成的 webp，无网络）。
		await project.writeFile(
			'assets/characters/xia/uniform/base.webp',
			await picture(96, 120, true),
		)
		await project.writeFile(
			'assets/characters/xia/uniform/neutral.webp',
			await picture(96, 120, true),
		)
		await project.write(projectFiles.assetRegistry(scope), {
			formatVersion,
			entries: [
				{
					id: 'xia/uniform/base',
					path: 'assets/characters/xia/uniform/base.webp',
					type: 'character',
					status: 'drawn',
					aliases: [],
				},
				{
					id: 'xia/uniform/neutral',
					path: 'assets/characters/xia/uniform/neutral.webp',
					type: 'expression',
					status: 'drawn',
					aliases: [],
				},
			],
		})
		project.database
			.prepare(
				"INSERT INTO asset (work_id, asset_key, kind, status) VALUES (?, ?, 'base', 'drawn')",
			)
			.run(workId, 'xia/uniform/base')
		project.database
			.prepare(
				"INSERT INTO asset (work_id, asset_key, kind, status) VALUES (?, ?, 'base', 'drawn')",
			)
			.run(workId, 'xia/uniform/neutral')
		await mkdir(join(profile, 'projects'), { recursive: true })
		await writeFile(join(profile, 'projects', workId), directory)
		skipOnboarding(profile)
		const app = await electron.launch({
			executablePath: require('electron'),
			args: ['apps/desktop', `--user-data-dir=${profile}`],
			env: {
				...process.env,
				ELECTRON_RENDERER_URL: '',
				NL_E2E: '1',
				NL_REPLAY: 'strict',
			},
		})
		try {
			const page = await app.firstWindow()
			await expect(page.getByText('创作端已就绪')).toBeAttached()
			await page.evaluate((id) => {
				window.location.hash = `/work/${id}/bible`
			}, workId)
			const index = page.getByTestId('bible-index')
			await expect(index).toBeVisible({ timeout: 20_000 })
			// 选中小夏让 dossier 呈现完整字段排版
			await index
				.locator('[data-testid="bible-index-row"]', { hasText: '小夏' })
				.click()
			await expect(page.getByTestId('bible-dossier')).toBeVisible()
			// 等侧栏缩略图真正解引加载完——否则证据里的造型表情还是空占位
			await expect(
				page.getByTestId('bible-dossier').locator('img').first(),
			).toBeVisible({ timeout: 15_000 })
			for (const theme of ['dark', 'light'] as const) {
				// 侧边栏主题开关是创作者用的真实入口（乐观即时应用并写入配置）
				await page
					.getByRole('button', {
						name: theme === 'dark' ? '暗色' : '亮色',
						exact: true,
					})
					.click()
				await expect
					.poll(() =>
						page.evaluate(() => document.documentElement.dataset.theme),
					)
					.toBe(theme)
				for (const [width, height] of [
					[1440, 900],
					[1920, 1080],
				] as const) {
					await app.evaluate(
						({ BrowserWindow }, [w, h]) =>
							BrowserWindow.getAllWindows()[0].setContentSize(w, h),
						[width, height],
					)
					await expect(page.getByTestId('bible-dossier')).toBeVisible()
					await page.evaluate(() => {
						const { promise, resolve } = Promise.withResolvers<void>()
						requestAnimationFrame(() => requestAnimationFrame(() => resolve()))
						return promise
					})
					await capture(page, `bible-${theme}-${width}x${height}.png`)
				}
			}
		} finally {
			await app.close()
		}
	} finally {
		await rm(root, { recursive: true, force: true })
	}
})
