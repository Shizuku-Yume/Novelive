import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import {
	type ElectronApplication,
	_electron as electron,
	expect,
	type Page,
	test,
} from '@playwright/test'
import { Project } from '../../packages/creator/src/project'
import { projectFiles } from '../../packages/format/src/model'
import { configuration } from '../fixtures/cassettes/m1b-gate/fixture'
import {
	chapterId,
	directory,
	instruction,
	revisionProject,
	sceneId,
	volumeId,
} from '../fixtures/cassettes/m2-revisions/fixture'
import { skipOnboarding } from './support/profile'

const require = createRequire(
	new URL('../../apps/desktop/package.json', import.meta.url),
)
const evidence = resolve('test-results/evidence/m2')
const chatDirectory = resolve(
	process.env.NL_CHAT_CASSETTE_DIR ?? 'tests/fixtures/cassettes/m2-gate',
)

async function capture(page: Page, name: string) {
	await page.evaluate(() => document.fonts.ready)
	expect(
		await page.evaluate(() =>
			[...document.querySelectorAll<HTMLElement>('*')]
				.filter((el) => {
					const style = getComputedStyle(el)
					return (
						el.clientHeight > 0 &&
						el.scrollHeight > el.clientHeight + 1 &&
						['auto', 'scroll'].includes(style.overflowY) &&
						style.scrollbarWidth !== 'none' &&
						getComputedStyle(el, '::-webkit-scrollbar').display !== 'none'
					)
				})
				.map((el) => el.className),
		),
	).toEqual([])
	await page.screenshot({
		path: join(evidence, `${name}.png`),
		animations: 'disabled',
	})
}

test('M2 revise a work through editor and Agent in real Electron', async () => {
	test.setTimeout(330_000)
	const recording = process.env.NL_REPLAY === 'record'
	if (
		recording &&
		(!process.env.NL_IMAGE_BASE_URL ||
			!process.env.NL_IMAGE_API_KEY ||
			!process.env.NL_CHAT_CASSETTE_DIR ||
			!process.env.NL_USAGE_CSV)
	)
		throw new Error(
			'Recording requires private NL_CHAT_CASSETTE_DIR and NL_USAGE_CSV, NL_IMAGE_BASE_URL and NL_IMAGE_API_KEY',
		)
	const root = await mkdtemp(join(tmpdir(), 'novelive-m2-gate-'))
	let app: ElectronApplication | undefined
	try {
		await mkdir(evidence, { recursive: true })
		const fixture = await revisionProject(root, { mode: 'strict', directory })
		const { workId, project } = fixture
		project.database
			.prepare(
				"INSERT INTO chapter (work_id, chapter_id, ord, user_state) VALUES (?, ?, 0, 'published')",
			)
			.run(workId, chapterId)
		project.database
			.prepare("UPDATE work SET status = 'done' WHERE work_id = ?")
			.run(workId)
		const secondSceneId = '11223344'
		const chapterRef = { volumeId, workId, chapterId }
		const chapterRecord = await project.read(projectFiles.chapter(chapterRef))
		await project.write(projectFiles.chapter(chapterRef), {
			...chapterRecord,
			paragraphIds: ['p0001', 'p0002'],
			sceneIds: [sceneId, secondSceneId],
		})
		await project.writeFile(
			projectFiles.chapterText(chapterId),
			'暮色中，一只纸船从桥下漂过。\n\n夜风吹过岸边。',
		)
		await project.writeFile(
			projectFiles.scene(chapterRef, secondSceneId),
			'scene 岸边\nsource p0002\n\n: 夜风吹过岸边。 #0003\n',
		)
		const projectDir = project.root
		project.close()
		const profile = join(root, 'profile')
		const missingLog = join(root, 'missing-replay.txt')
		// One explicit cassette directory per run: the m2-revisions rows come
		// first because the recorded gate consumed them ahead of the m2-gate
		// rows for keys both fixtures carry (the painter briefs and redraws);
		// gate-only rows keep their recorded order after them.
		const cassetteDirectory = recording ? chatDirectory : join(root, 'cassette')
		if (!recording) {
			await mkdir(cassetteDirectory, { recursive: true })
			const rows = await Promise.all(
				[directory, chatDirectory].map(async (source) =>
					(await readFile(join(source, 'cassette.jsonl'), 'utf8')).trim(),
				),
			)
			await writeFile(
				join(cassetteDirectory, 'cassette.jsonl'),
				`${rows.join('\n')}\n`,
			)
		}
		skipOnboarding(profile)
		const launch = () =>
			electron.launch({
				executablePath: require('electron'),
				args: ['apps/desktop', `--user-data-dir=${profile}`],
				env: {
					...process.env,
					ELECTRON_RENDERER_URL: '',
					NL_REPLAY: recording ? 'record' : 'strict',
					NL_CHAT_CASSETTE_DIR: cassetteDirectory,
					NL_PRODUCTION_CASSETTE_DIR: cassetteDirectory,
					NL_REPLAY_MISSING_LOG: missingLog,
				},
			})
		app = await launch()
		// The window appears only after the main process finishes async secrets
		// setup, so wait for it before resizing (same ordering as m2-bible).
		await app.firstWindow()
		await app.evaluate(({ BrowserWindow }) =>
			BrowserWindow.getAllWindows()[0].setContentSize(1440, 1000),
		)
		const dataDir = await app.evaluate(({ app }) => app.getPath('userData'))
		await mkdir(join(dataDir, 'projects'), { recursive: true })
		await writeFile(join(dataDir, 'projects', workId), projectDir)
		let page = await app.firstWindow()
		await expect(page.getByText('创作端已就绪')).toBeAttached()
		const endpoint = new URL(
			recording
				? (process.env.NL_IMAGE_BASE_URL as string)
				: 'https://relay.invalid/v1',
		)
		if (endpoint.pathname === '/') endpoint.pathname = '/v1'
		await page.evaluate(
			(patch) => window.novelive.call('config.update', patch).promise,
			{
				...configuration,
				models: {
					...configuration.models,
					main: {
						...configuration.models.main,
						model: 'gemini-3.8-flash',
						contextWindow: 12_000,
						maxOutputTokens: 1024,
						baseUrl: endpoint.href,
						apiKey: recording
							? (process.env.NL_IMAGE_API_KEY as string)
							: 'offline-placeholder',
					},
				},
			},
		)
		const openEditor = async () => {
			await page.evaluate((id) => {
				window.location.hash = `/work/${id}/edit`
			}, workId)
			await expect(page.getByRole('tab', { name: /^句子/ })).toBeVisible()
			await expect(
				page.locator('.editor-sentence-trigger').filter({ hasText: '纸船' }),
			).toBeVisible()
			await page.getByRole('tab', { name: '脚本', exact: true }).click()
			await expect(
				page.getByRole('textbox', { name: '剧本文本' }),
			).toContainText('纸船')
		}
		await openEditor()
		await page.getByRole('button', { name: '原文', exact: true }).click()
		await expect(page.getByRole('button', { name: /^暮色中/ })).toBeVisible()
		await page.getByLabel('场景', { exact: true }).selectOption('1')
		await expect(
			page.getByRole('button', { name: /^夜风吹过岸边/ }),
		).toHaveAttribute('aria-pressed', 'true')
		await page.getByRole('button', { name: /^暮色中/ }).click()
		await expect(page.getByRole('button', { name: /^暮色中/ })).toHaveAttribute(
			'aria-pressed',
			'true',
		)
		await page.getByRole('button', { name: '跳转到句子', exact: true }).click()
		await page.getByRole('menuitem').filter({ hasText: '暮色中' }).click()
		const startPreview = async () => {
			const stop = page
				.getByRole('button', { name: '停止预览', exact: true })
				.first()
			if (await stop.isVisible()) await stop.click()
			await page.getByRole('button', { name: '从当前句预览' }).click()
		}
		await startPreview()
		await expect(page.locator('.nl-player-text')).toHaveText(
			'暮色中，一只纸船从桥下漂过。',
			{ useInnerText: true },
		)
		await capture(page, '01-source-and-preview')
		const script = page.getByRole('textbox', { name: '剧本文本' })
		await page.getByRole('button', { name: '注音', exact: true }).click()
		await expect(script).toContainText('{ruby 读音}{/ruby}')
		await page.getByRole('button', { name: '放弃', exact: true }).click()
		await expect(script).not.toContainText('{ruby')
		await page.getByRole('button', { name: '重写本场景', exact: true }).click()
		await page.getByRole('textbox', { name: '重写要求' }).fill(instruction)
		await page.getByRole('button', { name: '重写场景', exact: true }).click()
		const diffs = page.getByRole('region', { name: '重写差异' })
		await expect(diffs.getByRole('checkbox')).not.toHaveCount(0)
		for (const label of await diffs.locator('label').all()) await label.click()
		await expect(
			diffs.getByRole('button', { name: '应用勾选差异' }),
		).toBeDisabled()
		await diffs.locator('label').filter({ hasText: '慢慢' }).click()
		await capture(page, '02-editor-rewrite')
		await diffs.getByRole('button', { name: '应用勾选差异' }).click()
		await expect(script).toContainText('慢慢')
		await expect(script).not.toContainText('笛声')
		await page.getByRole('button', { name: '更多', exact: true }).click()
		await page.getByRole('menuitem', { name: '修改历史' }).click()
		await expect(page.getByRole('region', { name: '修改历史' })).toContainText(
			'重写',
		)
		await page.getByRole('button', { name: '关闭', exact: true }).click()
		await page.evaluate(
			(connection) =>
				window.novelive.call('config.update', {
					models: {
						writing: {
							...connection,
							model: 'gemini-3.8-flash',
							maxOutputTokens: 1024,
						},
					},
				}).promise,
			{
				baseUrl: endpoint.href,
				apiKey: recording
					? (process.env.NL_IMAGE_API_KEY as string)
					: 'offline-placeholder',
			},
		)
		await page.getByRole('button', { name: /^Novelive Agent Ctrl/ }).click()
		const agent = page.getByRole('complementary', { name: 'Novelive Agent' })
		const composer = agent.getByRole('textbox', {
			name: '给 Novelive Agent 发消息',
		})
		await expect(agent.getByText('无法读取会话')).toHaveCount(0)
		await expect(composer).toBeEnabled()
		await capture(page, '03-agent-loaded')
		const prompt =
			'先输出 text 代码块，内容仅为「纸船与灯火」。对当前位置调用 propose_rewrite_scene 一次：instruction=将第一句改为「暮色里，一只纸船缓缓漂过。」并在结尾增加「远处传来笛声。」保留第二句及所有演出指令, reason=增加声音。确认后只回复「已生成，请勾选差异」。'
		await composer.fill(prompt)
		await agent.getByRole('button', { name: '发送', exact: true }).click()
		const card = agent.getByRole('region', { name: '确认卡' })
		await expect
			.poll(
				async () => {
					const diagnostics = await readFile(missingLog, 'utf8').catch(() => '')
					const missing = diagnostics.match(
						/Missing strict replay cassette:[^\n]+/,
					)
					if (missing) throw new Error(missing[0])
					return card
						.getByRole('button', { name: '确认', exact: true })
						.isVisible()
				},
				{ timeout: 95_000 },
			)
			.toBe(true)
		await expect(
			agent.locator('pre').filter({ hasText: '纸船与灯火' }),
		).toBeVisible()
		await expect(script).not.toContainText('笛声')
		const codeBlock = agent.locator('[data-streamdown="code-block"]').filter({
			hasText: '纸船与灯火',
		})
		await expect(codeBlock.getByRole('button')).toHaveCount(2)
		expect(
			await codeBlock.evaluate((block) => {
				const header = block.querySelector(
					'[data-streamdown="code-block-header"]',
				) as HTMLElement
				const actions = block.querySelector(
					'[data-streamdown="code-block-actions"]',
				) as HTMLElement
				const body = block.querySelector(
					'[data-streamdown="code-block-body"]',
				) as HTMLElement
				const pre = block.querySelector('pre') as HTMLElement
				const headerBounds = header.getBoundingClientRect()
				const actionsBounds = actions.getBoundingClientRect()
				return {
					surface:
						getComputedStyle(block).backgroundColor !== 'rgba(0, 0, 0, 0)',
					border: parseFloat(getComputedStyle(block).borderTopWidth) > 0,
					padding: parseFloat(getComputedStyle(body).paddingTop) > 0,
					headerAligned:
						Math.abs(
							headerBounds.y +
								headerBounds.height / 2 -
								actionsBounds.y -
								actionsBounds.height / 2,
						) < 2,
					iconButtons: [...actions.querySelectorAll('button')].every(
						(button) =>
							getComputedStyle(button).borderTopWidth === '0px' &&
							button.clientWidth === 32,
					),
					wrap: getComputedStyle(pre).whiteSpace === 'pre-wrap',
					cjkFont: getComputedStyle(pre).fontFamily.includes('Noto Sans SC'),
				}
			}),
		).toEqual({
			surface: true,
			border: true,
			padding: true,
			headerAligned: true,
			iconButtons: true,
			wrap: true,
			cjkFont: true,
		})
		await capture(page, '04-agent-cjk-confirm')
		await card.getByRole('button', { name: '确认', exact: true }).click()
		const chatDiff = card.getByRole('region', { name: '重写差异' })
		await expect(chatDiff.getByRole('checkbox')).not.toHaveCount(0, {
			timeout: 95_000,
		})
		await expect(
			agent.getByText('已生成，请勾选差异', { exact: true }),
		).toBeVisible({ timeout: 95_000 })
		await expect(
			agent.getByRole('button', { name: '停止', exact: true }),
		).toHaveCount(0, { timeout: 95_000 })
		await page.getByRole('button', { name: /^Novelive Agent Ctrl/ }).click()
		await page.getByRole('button', { name: /^Novelive Agent Ctrl/ }).click()
		await expect(chatDiff).toBeVisible()
		for (const label of await chatDiff.locator('label').all())
			await label.click()
		await expect(
			chatDiff.getByRole('button', { name: '应用勾选差异' }),
		).toBeDisabled()
		await chatDiff
			.locator('ins', { hasText: '笛声' })
			.locator('..')
			.locator('label')
			.click()
		await capture(page, '05-agent-rewrite-selected')
		const beforeAgent = (
			await script.locator('.cm-line').allTextContents()
		).join('\n')
		await script.fill(beforeAgent.replace('桥下很安静', '未保存的桥下修改'))
		await chatDiff.getByRole('button', { name: '应用勾选差异' }).click()
		await expect(
			page.getByText('章节已更新，当前修改已保留；放弃修改后加载新版本'),
		).toBeVisible()
		await expect(script).toContainText('未保存的桥下修改')
		await page.getByRole('button', { name: /^Novelive Agent Ctrl/ }).click()
		await script.fill(beforeAgent)
		await expect(
			page.getByRole('button', { name: '放弃', exact: true }),
		).toBeEnabled()
		await page.getByRole('button', { name: '放弃', exact: true }).click()
		await expect(script).toContainText('笛声')
		await expect(script).toContainText('慢慢')
		await expect(script).not.toContainText('缓缓')
		await page.getByRole('button', { name: /^Novelive Agent Ctrl/ }).click()
		await capture(page, '05-agent-rewrite-applied')
		const history = await page.evaluate(
			(target) => window.novelive.call('editor.history', target).promise,
			{ workId, chapterId },
		)
		expect(
			history.entries.filter((entry) => entry.kind === 'rewrite'),
		).toHaveLength(2)
		await app.close()
		app = await launch()
		await app.firstWindow()
		await app.evaluate(({ BrowserWindow }) =>
			BrowserWindow.getAllWindows()[0].setContentSize(1440, 1000),
		)
		page = await app.firstWindow()
		await expect(page.getByText('创作端已就绪')).toBeAttached()
		await openEditor()
		await expect(page.getByRole('textbox', { name: '剧本文本' })).toContainText(
			'笛声',
		)
		const reopened = await page.evaluate(
			(target) => window.novelive.call('editor.history', target).promise,
			{ workId, chapterId },
		)
		expect(reopened).toEqual(history)
		await page.getByRole('button', { name: /^Novelive Agent Ctrl/ }).click()
		await expect(
			page.getByRole('status').filter({ hasText: '已确认' }).first(),
		).toBeVisible()
		await expect(page.getByRole('region', { name: '重写差异' })).toHaveCount(0)
		await capture(page, '06-reopened-persisted')
		await page.getByRole('button', { name: /^Novelive Agent Ctrl/ }).click()
		await page.evaluate(
			(patch) => window.novelive.call('config.update', patch).promise,
			configuration,
		)
		await page.evaluate(() => {
			const decode = HTMLImageElement.prototype.decode
			document.body.dataset.previewImageDecodes = '0'
			HTMLImageElement.prototype.decode = async function () {
				await decode.call(this)
				document.body.dataset.previewImageSrc = this.currentSrc
				document.body.dataset.previewImageDecodes = String(
					Number(document.body.dataset.previewImageDecodes) + 1,
				)
			}
		})
		await page.getByRole('button', { name: '从当前句预览' }).click()
		await expect(page.locator('canvas')).toBeVisible()
		await expect(page.locator('.nl-player-text')).toContainText('暮色里')
		const previewBefore = await page
			.locator('body')
			.getAttribute('data-preview-image-src')
		expect(previewBefore).toMatch(/^novelive:\/\/cache\//)
		// Exercise the Agent-approval `novelive:asset-changed` contract end to end:
		// the open editor must re-resolve the asset, restart the preview and keep
		// the session (undo stays enabled, no reopen). The decode count spans the
		// redraw below: the replaced asset has new content, a new content hash and
		// therefore a new cache URL the restarted preview must load and decode.
		const decodesBefore = await page.evaluate(() =>
			Number(document.body.dataset.previewImageDecodes),
		)
		const imageBefore = await page.evaluate(
			(workId) =>
				window.novelive.call('editor.imageRevision', {
					workId,
					assetId: 'ada/uniform/neutral',
				}).promise,
			workId,
		)
		const beforeImage = (
			await page
				.getByRole('textbox', { name: '剧本文本' })
				.locator('.cm-line')
				.allTextContents()
		).join('\n')
		await page
			.getByRole('textbox', { name: '剧本文本' })
			.fill(beforeImage.replace('桥下很安静', '桥下依然很安静'))
		await page.getByRole('textbox', { name: '剧本文本' }).press('Control+Home')
		await page
			.getByRole('button', { name: '保存', exact: true })
			.first()
			.click()
		await expect(
			page.getByRole('button', { name: '撤销', exact: true }),
		).toBeEnabled()
		await page.evaluate(() => {
			const observer = new MutationObserver(() => {
				if (
					document.querySelector(
						'[role="status"][aria-label="正在生成图片"] svg',
					)
				)
					document.body.dataset.imageLoadingObserved = 'true'
			})
			observer.observe(document.body, { childList: true, subtree: true })
		})
		await page
			.getByRole('toolbar', { name: '场景图片' })
			.getByRole('button', { name: /Ada/ })
			.click()
		await page.getByRole('button', { name: '重新生成立绘' }).click()
		await page.getByRole('menuitem', { name: '带要求重绘…' }).click()
		await page.getByRole('textbox', { name: '重绘要求' }).fill('光线更柔和')
		await page
			.getByRole('button', { name: '出一张，直接替换', exact: true })
			.click()
		await expect
			.poll(
				async () => {
					const statuses = await page.getByRole('status').allTextContents()
					return statuses.some((s) => s.includes('图片已替换'))
				},
				{ timeout: 30_000, intervals: [100, 200, 500] },
			)
			.toBe(true)
		await expect
			.poll(async () => {
				const diagnostics = await readFile(missingLog, 'utf8').catch(() => '')
				if (diagnostics) throw new Error(diagnostics)
				const alerts = await page.getByRole('alert').allTextContents()
				if (alerts.length) throw new Error(alerts.join('\n'))
				return (
					await page.evaluate(
						(workId) =>
							window.novelive.call('editor.history', { workId }).promise,
						workId,
					)
				).entries.filter((entry) => entry.kind === 'image').length
			})
			.toBe(1)
		const imageAfter = await page.evaluate(
			(workId) =>
				window.novelive.call('editor.imageRevision', {
					workId,
					assetId: 'ada/uniform/neutral',
				}).promise,
			workId,
		)
		expect(imageAfter.revision).not.toBe(imageBefore.revision)
		const replacedPreview = await page.evaluate(async (workId) => {
			const asset = await window.novelive.call('production.resolveAsset', {
				workId,
				assetId: 'ada/uniform/neutral',
			}).promise
			return asset && window.novelive.resourceUrl(asset.cachePath)
		}, workId)
		expect(replacedPreview).not.toBe(previewBefore)
		expect(replacedPreview?.split('/').at(-1)).not.toBe(
			previewBefore?.split('/').at(-1),
		)
		await expect(page.locator('body')).toHaveAttribute(
			'data-preview-image-src',
			replacedPreview as string,
		)
		await page.evaluate((id) => {
			window.dispatchEvent(
				new CustomEvent('novelive:asset-changed', {
					detail: { workId: id, assetId: 'ada/uniform/neutral' },
				}),
			)
		}, workId)
		await expect
			.poll(() =>
				page.evaluate(() => Number(document.body.dataset.previewImageDecodes)),
			)
			.toBeGreaterThan(decodesBefore)
		await expect(
			page.getByRole('button', { name: '撤销', exact: true }),
		).toBeEnabled()
		await expect(page.locator('canvas')).toBeVisible()
		expect(
			await page.evaluate(() => !document.querySelector('[aria-busy="true"]')),
		).toBe(true)
		await expect(page.locator('body')).toHaveAttribute(
			'data-image-loading-observed',
			'true',
		)
		await expect(
			page.getByRole('button', { name: '撤销', exact: true }),
		).toBeEnabled()
		await page.getByRole('button', { name: '撤销', exact: true }).click()
		await expect(
			page.getByRole('textbox', { name: '剧本文本' }),
		).not.toContainText('依然')
		await expect(page.locator('canvas')).toBeVisible()
		await expect(page.locator('.nl-player-text')).toHaveText(
			'暮色里，一只纸船从桥下慢慢漂过。',
			{ useInnerText: true },
		)
		await capture(page, '07-image-redrawn')
		await page
			.getByRole('toolbar', { name: '场景图片' })
			.getByRole('button', { name: /Ada/ })
			.click()
		await page.getByRole('button', { name: '重新生成立绘' }).click()
		await page.getByRole('menuitem', { name: '带要求重绘…' }).click()
		// 共享重绘流程的菜单已从立绘卡片点开，目标图片随卡片确定，
		// 不再有「图片」下拉——清空要求后直接多张再挑。
		await expect(
			page.getByRole('region', { name: '场景图片' }).getByRole('status'),
		).toHaveCount(0)
		await page.getByRole('textbox', { name: '重绘要求' }).fill('')
		await page
			.getByRole('button', { name: '多出几张再挑', exact: true })
			.click()
		const candidates = page.getByRole('region', { name: '候选图片' })
		await expect(candidates.getByRole('img')).toHaveCount(2)
		await expect
			.poll(() =>
				candidates
					.getByRole('img')
					.evaluateAll((images) =>
						images.every(
							(image) => (image as HTMLImageElement).naturalWidth > 0,
						),
					),
			)
			.toBe(true)
		const selectedImage = await candidates
			.getByRole('img')
			.nth(1)
			.getAttribute('src')
		await candidates
			.getByRole('button', { name: '选择版本 2', exact: true })
			.click()
		await expect(candidates).toHaveCount(0)
		await expect(
			page.getByRole('region', { name: '场景图片' }).getByRole('status'),
		).toHaveCount(0)
		await expect
			.poll(async () =>
				(await page.locator('body').getAttribute('data-preview-image-src'))
					?.split('/')
					.at(-1),
			)
			.toBe(selectedImage?.split('/').at(-1))
		await expect
			.poll(
				async () =>
					(
						await page.evaluate(
							(workId) =>
								window.novelive.call('editor.history', { workId }).promise,
							workId,
						)
					).entries.filter((entry) => entry.kind === 'image').length,
			)
			.toBe(2)
		await expect(page.locator('.nl-player-text')).toHaveText(
			'暮色里，一只纸船从桥下慢慢漂过。',
			{ useInnerText: true },
		)
		await capture(page, '08-image-candidate-applied')
		await page.getByRole('button', { name: '跳转到句子', exact: true }).click()
		await page.getByRole('menuitem').filter({ hasText: '桥下很安静' }).click()
		const reopenedScript = page.getByRole('textbox', { name: '剧本文本' })
		await reopenedScript.press('End')
		await reopenedScript.press('Home')
		await reopenedScript.press('ArrowRight')
		await reopenedScript.press('ArrowRight')
		await page.keyboard.insertText('{ruby はし}')
		await reopenedScript.press('ArrowRight')
		await page.keyboard.insertText('{/ruby}')
		await page
			.getByRole('button', { name: '保存', exact: true })
			.first()
			.click()
		// 保存成功后脏状态清除：整个草稿操作区（未保存/放弃/保存）
		// 一起消失，与旧的「保存当前句消失」断言同义——修改不再待存。
		await expect(
			page.getByRole('button', { name: '保存', exact: true }),
		).toHaveCount(0)
		await startPreview()
		const rubyReading = page.locator('.nl-text-display ruby rt').first()
		await expect(rubyReading).toHaveText('はし')
		await expect(rubyReading).toBeVisible()
		await page.getByRole('button', { name: '撤销', exact: true }).click()
		await expect(reopenedScript).not.toContainText('{ruby')
		await page.getByLabel('场景', { exact: true }).selectOption('1')
		await page
			.getByRole('toolbar', { name: '场景图片' })
			.getByRole('button', { name: /Ada/ })
			.click()
		await page.getByRole('button', { name: '重新生成立绘' }).click()
		await page.getByRole('menuitem', { name: '带要求重绘…' }).click()
		// 共享重绘流程里目标图片随卡片菜单确定（此处是立绘卡），
		// 「图片」下拉已随旧对话框一起移除；验证带要求对话框本身打开。
		await expect(page.getByRole('textbox', { name: '重绘要求' })).toBeVisible()
		await page.keyboard.press('Escape')
		await page.getByRole('button', { name: '跳转到句子', exact: true }).click()
		await page.getByRole('menuitem').filter({ hasText: '夜风吹过岸边' }).click()
		await startPreview()
		await expect(page.locator('.nl-player-text')).toHaveText('夜风吹过岸边。', {
			useInnerText: true,
		})
		await page.getByRole('button', { name: '更多', exact: true }).click()
		await page.getByRole('menuitem', { name: '存为规则' }).click()
		await page.getByRole('textbox', { name: '规则内容' }).fill('保持水彩质感')
		await page.getByRole('button', { name: '保存规则', exact: true }).click()
		await expect(page.getByText('保持水彩质感')).toBeVisible()
		await page.keyboard.press('Escape')
		{
			using writable = await Project.open(projectDir)
			const registryFile = projectFiles.assetRegistry({ level: 'series' })
			const registry = await writable.read(registryFile)
			await writable.write(registryFile, {
				...registry,
				entries: [
					...registry.entries,
					{
						id: 'ada/uniform/smile',
						path: fixture.path,
						type: 'expression',
						status: 'drawn',
						aliases: [],
					},
				],
			})
		}
		await page.evaluate((id) => {
			window.location.hash = `/work/${id}`
		}, workId)
		await openEditor()
		await page.getByRole('button', { name: '跳转到句子', exact: true }).click()
		await page.getByRole('menuitem').filter({ hasText: '桥下很安静' }).click()
		const expressionSelect = page
			.getByRole('region', { name: '选中的句子' })
			.getByLabel('表情', { exact: true })
		await expect(expressionSelect).toHaveValue('ada/uniform/neutral')
		await expressionSelect.selectOption('ada/uniform/smile')
		await expect(page.getByRole('textbox', { name: '剧本文本' })).toContainText(
			'@show ada/uniform/smile center',
		)
		await startPreview()
		await expect(page.locator('.nl-player-text')).toHaveText('桥下很安静。', {
			useInnerText: true,
		})
		await page.getByRole('button', { name: '更多', exact: true }).click()
		await page.getByRole('menuitem', { name: '修改历史' }).click()
		await expect(page.getByRole('region', { name: '修改历史' })).toContainText(
			'表情',
		)
		await page.getByRole('button', { name: '关闭', exact: true }).click()
		await page.getByLabel('撤销', { exact: true }).click()
		await expect(
			page.getByRole('textbox', { name: '剧本文本' }),
		).not.toContainText('ada/uniform/smile')
	} finally {
		await app?.close()
		await rm(root, { recursive: true, force: true })
	}
})
