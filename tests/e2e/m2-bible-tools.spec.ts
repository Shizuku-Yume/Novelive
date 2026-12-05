import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { _electron as electron, expect, test } from '@playwright/test'
import { Project } from '../../packages/creator/src/project'
import {
	defaultWorkSettings,
	formatVersion,
	projectFiles,
} from '../../packages/format/src/model'
import { skipOnboarding } from './support/profile'

const require = createRequire(
	new URL('../../apps/desktop/package.json', import.meta.url),
)
const workId = 'a1b2c3d4-e5f6-4a7b-8c9d-0e1f2a3b4c5d'
const volumeId = 'v0001'
const scope = { level: 'series' } as const

/** BI-4/BI-5/BI-7/BI-8：保留过期图片、内联编辑、截止章重置、缺省卷解析。 */
test('M2 bible creator tools: inline edit, keep stale asset, cutoff reset', async () => {
	test.setTimeout(90_000)
	const root = await mkdtemp(join(tmpdir(), 'novelive-m2-bible-tools-'))
	const directory = join(root, 'fixture')
	const profile = join(root, 'profile')
	const evidence = process.env.NL_EVIDENCE_DIR ?? 'test-results/evidence'
	try {
		using project = await Project.create(directory, {
			formatVersion,
			seriesId: 'fixture',
			title: '纸上工具',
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
			title: '纸上工具',
			chapterIds: ['ch01', 'ch02'],
			version: 1,
			minReaderVersion: 1,
			appVersion: '0.1.0',
			language: 'zh-CN',
			settings: defaultWorkSettings(),
		})
		for (const chapterId of ['ch01', 'ch02']) {
			await project.write(
				projectFiles.chapter({ volumeId, workId, chapterId }),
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
				'小夏在桥边。\n',
			)
		}
		project.database
			.prepare(
				'INSERT INTO work (work_id, title, queue_pos, created_at) VALUES (?, ?, 0, 0)',
			)
			.run(workId, '纸上工具')
		await project.write(projectFiles.character(scope, 'xia'), {
			formatVersion,
			entries: [
				{
					id: 'xia',
					name: '小夏',
					aliases: [],
					status: 'confirmed',
					personality: '谨慎',
					appearance: { description: '黑发' },
					costumes: [{ id: 'uniform', description: '蓝色制服' }],
					expressions: [{ id: 'neutral', description: '平静' }],
				},
			],
		})
		// 一张过期基准图 + 一张已画表情图（重绘菜单证据用）
		project.database
			.prepare(
				"INSERT INTO asset (work_id, asset_key, kind, status) VALUES (?, ?, 'base', 'stale')",
			)
			.run(workId, 'xia/uniform/base')
		const { picture } = await import('../fixtures/cassettes/m1b-art/fixture')
		await project.writeFile(
			'assets/characters/xia/uniform/neutral.webp',
			await picture(64, 96, true),
		)
		await project.write(projectFiles.assetRegistry(scope), {
			formatVersion,
			entries: [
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
			await app.evaluate(({ BrowserWindow }) =>
				BrowserWindow.getAllWindows()[0].setContentSize(1440, 1000),
			)
			// BI-8: 无 volume 参数打开，应重定向到归属卷而不是硬编码失败
			await page.evaluate((id) => {
				window.location.hash = `/work/${id}/bible`
			}, workId)
			await expect(
				page.getByRole('heading', { name: '设定集', exact: true }),
			).toBeVisible()
			await expect(page.getByRole('combobox', { name: '切换卷' })).toHaveValue(
				volumeId,
			)

			// BI-5: 零跳转内联编辑角色性格——从索引行进入档案，
			// 点字段即进入自动生长的编辑框，失焦保存。
			const index = page.getByTestId('bible-index')
			await expect(index).toBeVisible()
			await index
				.locator('[data-testid="bible-index-row"]', { hasText: '小夏' })
				.click()
			const dossier = page.getByTestId('bible-dossier')
			const personality = dossier.locator(
				'[data-testid="bible-editable"][data-field="personality"]',
			)
			await expect(personality).toContainText('谨慎')
			await personality.click()
			const input = dossier.getByTestId('bible-editable-input')
			await expect(input).toBeFocused()
			await input.fill('沉稳而谨慎')
			await input.blur()
			await expect(dossier.getByTestId('bible-saved-indicator')).toBeVisible()
			await expect(personality).toContainText('沉稳而谨慎')
			await page.screenshot({
				path: `${evidence}/s4-bible-inline-edit.png`,
				fullPage: true,
			})

			// ED-9/BI-6: 设定集的重绘入口在表情缩略图的灯箱里——缩略图归情境侧栏，
			// 点开灯箱后底部是共享流程菜单（出一张直接替换/多出几张再挑/带要求重绘），
			// 不再是一键静默替换。
			const exprThumb = dossier
				.getByRole('complementary')
				.getByRole('button', { name: /平静/ })
				.first()
			await expect(exprThumb).toBeVisible()
			await exprThumb.click()
			const lightbox = page.getByRole('dialog')
			const exprRegen = lightbox.getByRole('button', {
				name: '重新生成',
				exact: true,
			})
			await expect(exprRegen).toBeVisible()
			await exprRegen.click()
			const regenMenu = page.getByRole('menu', { name: '重新生成' })
			await expect(
				regenMenu.getByRole('menuitem', { name: '出一张，直接替换' }),
			).toBeVisible()
			await expect(
				regenMenu.getByRole('menuitem', { name: '多出几张再挑' }),
			).toBeVisible()
			await expect(
				regenMenu.getByRole('menuitem', { name: '带要求重绘…' }),
			).toBeVisible()
			await page.screenshot({
				path: `${evidence}/s3-bible-regenerate-menu.png`,
				fullPage: true,
			})
			await page.keyboard.press('Escape')
			// 菜单关掉后再关掉灯箱，后续步骤在干净的设定集页上进行
			await page.keyboard.press('Escape')
			await expect(page.getByRole('dialog')).toHaveCount(0)

			// BI-7: 截止章步进器手动提前出现重置按钮，重置后消失
			const back = page.getByRole('button', { name: '提前一章' })
			await expect(back).toBeVisible()
			await back.click()
			const reset = page.getByRole('button', { name: '重置为最新章' })
			await expect(reset).toBeVisible()
			await reset.click()
			await expect(
				page.getByRole('button', { name: '重置为最新章' }),
			).toHaveCount(0)

			// BI-4: 过期图片抽屉 → 保留确认对话框（连带范围单选可见）→ 已保留。
			await page.evaluate((id) => {
				window.location.hash = `/work/${id}/production`
			}, workId)
			const drawerEntry = page.getByRole('button', { name: /张图过期/ })
			await expect(drawerEntry).toBeVisible()
			await drawerEntry.click()
			const drawer = page.getByRole('dialog', { name: '过期图片' })
			await expect(drawer.getByText('小夏 · 蓝色制服 · Base')).toBeVisible()
			// ED-9: 过期抽屉的重画入口是共享流程菜单（出一张/多几张/带要求），
			// 不再是一键静默替换。
			await drawer
				.getByRole('button', { name: '重画', exact: true })
				.first()
				.click()
			const staleMenu = page.getByRole('menu', { name: '重画' })
			await expect(
				staleMenu.getByRole('menuitem', { name: '出一张，直接替换' }),
			).toBeVisible()
			await expect(
				staleMenu.getByRole('menuitem', { name: '多出几张再挑' }),
			).toBeVisible()
			await expect(
				staleMenu.getByRole('menuitem', { name: '带要求重绘…' }),
			).toBeVisible()
			await page.keyboard.press('Escape')
			await drawer.getByRole('button', { name: '保留' }).click()
			const confirm = page.getByRole('dialog', { name: '保留这张图片？' })
			await expect(confirm).toBeVisible()
			await expect(confirm.getByText('连带保留它的差分/表情')).toBeVisible()
			await confirm
				.getByRole('radio', { name: '连带保留它的差分/表情' })
				.check()
			await page.screenshot({
				path: `${evidence}/s4-keep-stale.png`,
				fullPage: true,
			})
			await confirm.getByRole('button', { name: '保留', exact: true }).click()
			await expect(page.getByText(/已保留/)).toBeVisible()
			const keptStatus = await page.evaluate(async (id) => {
				// 保留后再调一次必须报 validation（而非无信息的 internal）：
				// 状态已不是过期
				try {
					await window.novelive.call('production.keepStaleAsset', {
						workId: id,
						assetId: 'xia/uniform/base',
						scope: 'asset',
					}).promise
					return 'unexpected'
				} catch (error) {
					return (error as { code: string }).code
				}
			}, workId)
			expect(keptStatus).toBe('validation')
		} finally {
			await app.close()
		}
	} finally {
		await rm(root, { recursive: true, force: true })
	}
})

/** BI-1：准备进行中——横幅可见，bible.changed 事件触发条目实时出现。 */
test('M2 bible preparation: banner visible and entries appear live', async () => {
	test.setTimeout(90_000)
	const root = await mkdtemp(join(tmpdir(), 'novelive-m2-bible-preparation-'))
	const directory = join(root, 'fixture')
	const profile = join(root, 'profile')
	const evidence = process.env.NL_EVIDENCE_DIR ?? 'test-results/evidence'
	// 准备状态是瞬态的：只有在准备真正进行中打开设定集才能看到横幅。
	// 本地模型服务器收下预览请求后不回应，准备因此真实地停在进行中——
	// 不是 mock 渲染层，而是整条后端链路（会话 → 准备 → peekPreparation
	// → bible.get → 横幅）的真实状态。
	const { createServer } = await import('node:http')
	let stalledRequests = 0
	let closing = false
	const pendingResponses = new Set<import('node:http').ServerResponse>()
	const releasePending = () => {
		closing = true
		for (const response of pendingResponses) {
			try {
				response.writeHead(500)
				response.end()
				// keep-alive 连接会把事件循环钉住：毁掉套接字 electron 才能退出
				response.socket?.destroySoon()
			} catch {}
		}
		pendingResponses.clear()
	}
	const stalled = createServer((request, response) => {
		request.resume()
		request.on('end', () => {
			stalledRequests += 1
			// 收尾后到达的新请求立即 500，不再挂起——否则会话重试/兼容探针
			// 的后续请求会在 app.close 时重新卡住准备
			if (closing) {
				response.writeHead(500)
				response.end()
				response.socket?.destroySoon()
				return
			}
			pendingResponses.add(response)
			// 请求挂起：准备保持在进行中；测试收尾时统一释放
		})
	})
	try {
		await new Promise<void>((resolve) =>
			stalled.listen(0, '127.0.0.1', resolve),
		)
		const port = (stalled.address() as { port: number }).port
		using project = await Project.create(directory, {
			formatVersion,
			seriesId: 'fixture',
			title: '纸上工具',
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
			title: '纸上工具',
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
		await project.writeFile(projectFiles.chapterText('ch01'), '小夏在桥边。\n')
		project.database
			.prepare(
				'INSERT INTO work (work_id, title, queue_pos, created_at) VALUES (?, ?, 0, 0)',
			)
			.run(workId, '纸上工具')
		await project.write(projectFiles.character(scope, 'xia'), {
			formatVersion,
			entries: [
				{
					id: 'xia',
					name: '小夏',
					aliases: [],
					status: 'confirmed',
					personality: '谨慎',
					appearance: { description: '黑发' },
				},
			],
		})
		await mkdir(join(profile, 'projects'), { recursive: true })
		await writeFile(join(profile, 'projects', workId), directory)
		skipOnboarding(profile)
		const text = {
			baseUrl: `http://127.0.0.1:${port}/v1`,
			apiKey: 'offline-placeholder',
			format: 'openai-completions',
			contextWindow: 12_000,
			maxOutputTokens: 4096,
			compat: 'auto',
		} as const
		const app = await electron.launch({
			executablePath: require('electron'),
			args: ['apps/desktop', `--user-data-dir=${profile}`],
			env: {
				...process.env,
				ELECTRON_RENDERER_URL: '',
				NL_E2E: '1',
				// replay 模式：没有 cassette 的请求落到真实网络——即本地挂起服务器
				NL_REPLAY: 'replay',
			},
		})
		try {
			const page = await app.firstWindow()
			await expect(page.getByText('创作端已就绪')).toBeAttached({
				timeout: 20_000,
			})
			await app.evaluate(({ BrowserWindow }) =>
				BrowserWindow.getAllWindows()[0].setContentSize(1440, 1000),
			)
			await page.evaluate(
				(patch) => window.novelive.call('config.update', patch).promise,
				{
					models: {
						fast: { ...text, model: 'stall-fast' },
						main: { ...text, model: 'stall-main', inheritFast: false },
						writing: { ...text, model: 'stall-writing', inheritFast: false },
						visual: { ...text, model: 'stall-visual', inheritFast: false },
					},
				},
			)
			// 打开制作页并显式「开始制作」（D1：准备只由显式动作开始，
			// 打开页面本身不消耗模型调用）→ 后台准备开始
			// （预览请求挂起在本地服务器）。
			await page.evaluate((id) => {
				window.location.hash = `/work/${id}/production`
			}, workId)
			await page.getByRole('button', { name: '开始制作' }).click()
			// 等本地服务器真正收到预览请求——准备确定已进入进行中状态。
			// 请求挂起期间 preparation.running 必然为真。
			await expect
				.poll(() => stalledRequests, { timeout: 15_000 })
				.toBeGreaterThan(0)
			// 打开设定集：横幅来自 bible.get 的 preparation.running
			await page.evaluate((id) => {
				window.location.hash = `/work/${id}/bible`
			}, workId)
			await expect(page.getByText('正在整理设定，条目会陆续出现')).toBeVisible({
				timeout: 15_000,
			})
			// 既有条目与横幅同时可见
			await expect(page.getByText('谨慎').first()).toBeVisible()
			await page.screenshot({
				path: `${evidence}/s4-bible-preparation.png`,
				fullPage: true,
			})
			// 截图后立即释放挂起的预览请求：准备失败落定，运行时能干净关闭。
			// 挂起只用于固定"进行中"这个瞬态，实时性验证不依赖它。
			releasePending()
			// 实时性（BI-1）：真实的 bible.patch 经 runtime 发布 bible.changed，
			// 页面无需手动刷新即重载显示新值。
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
					changes: { personality: '沉稳而谨慎' },
				}).promise
			}, workId)
			await expect(page.getByText('沉稳而谨慎').first()).toBeVisible()
		} finally {
			releasePending()
			// 断言完成后关闭是纯粹的测试卫生：准备中止链路（会话排水/预览
			// 中止传播）属于制作运行时自身的行为，不在本 spec 的验证范围内，
			// 而挂起服务器留下的中止在途请求可能拖住它——宽限关闭后强杀。
			const closing = app.close().catch(() => undefined)
			const escaped = await Promise.race([
				closing.then(() => false),
				new Promise<true>((resolve) => setTimeout(() => resolve(true), 10_000)),
			])
			if (escaped) {
				app.process().kill('SIGKILL')
				await closing
			}
		}
	} finally {
		stalled.closeAllConnections?.()
		await new Promise((resolve) => stalled.close(resolve))
		await rm(root, { recursive: true, force: true })
	}
})
