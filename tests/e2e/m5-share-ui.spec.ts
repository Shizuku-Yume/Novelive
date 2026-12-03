import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { ShareRequest, ShareResponse } from '@novelive/creator/contract'
import { _electron as electron, expect, test } from '@playwright/test'
import { build } from 'vite'
import { skipOnboarding } from './support/profile'

const require = createRequire(
	new URL('../../apps/desktop/package.json', import.meta.url),
)
const workId = '3d6404ce-00cb-4de7-88a9-eb4aac4e31cf'
const newId = '406f9aeb-88cb-494d-b4c8-e4c223884409'
const olderId = '3f8328ae-e231-4814-91a8-144e97c7cfae'
const work = { workId, version: 2 }
const title = '测试作品'
const projectRoot = '/projects/book'
const volumeId = 'vol_1'
const packagePath = '/import/book.novelive'
const copyPath = '/projects/copy'
const exportPath = '/export/book.novelive'
const results = {
	previewExport: {
		ok: true,
		result: {
			operation: 'previewExport',
			warnings: [{ workId, chapterId: 'ch_1', title: '需要处理的第一章' }],
		},
	},
	export: { ok: true, result: { operation: 'export', works: [work] } },
	inspectImport: {
		ok: true,
		result: {
			operation: 'inspectImport',
			works: [
				{ relation: 'update', work, title, installedVersion: 1 },
				{
					relation: 'new',
					work: { workId: newId, version: 1 },
					title: '新作品',
				},
				{
					relation: 'older',
					work: { workId: olderId, version: 1 },
					title: '旧作品',
					installedVersion: 3,
				},
			],
		},
	},
	import: {
		ok: true,
		result: {
			operation: 'import',
			works: [work, { workId: newId, version: 1 }],
		},
	},
	importAsProject: {
		ok: true,
		result: {
			operation: 'importAsProject',
			projectRoot: copyPath,
			workIds: [newId],
		},
	},
	cancel: {
		ok: true,
		result: { operation: 'cancel', found: true },
	},
} satisfies Record<ShareRequest['operation'], ShareResponse>

test('M5 share surfaces confirm overwrite after adding the package extension', async () => {
	const profile = await mkdtemp(join(tmpdir(), 'novelive-share-picker-'))
	try {
		const stem = join(profile, '作品')
		const destination = `${stem}.novelive`
		await writeFile(destination, 'existing work')
		skipOnboarding(profile)
		const app = await electron.launch({
			executablePath: require('electron'),
			args: ['apps/desktop', `--user-data-dir=${profile}`],
			env: { ...process.env, ELECTRON_RENDERER_URL: '', NL_REPLAY: 'strict' },
		})
		try {
			const page = await app.firstWindow()
			await app.evaluate(
				({ dialog }, paths) => {
					let confirms = 0
					dialog.showSaveDialog = async () => ({
						canceled: false,
						filePath: paths.shift() ?? '',
					})
					dialog.showMessageBox = async () => ({
						response: confirms++ === 1 ? 1 : 0,
						checkboxChecked: false,
					})
				},
				[stem, stem, destination, join(profile, '新作品')],
			)
			const pick = () =>
				page.evaluate(() => window.novelive.pickPackageDestination?.())
			expect(await pick()).toBeNull()
			expect(await pick()).toBe(destination)
			expect(await pick()).toBe(destination)
			expect(await pick()).toBe(join(profile, '新作品.novelive'))
		} finally {
			await app.close()
		}
	} finally {
		await rm(profile, { recursive: true, force: true })
	}
})

test('M5 share surfaces review export, approve updates and import as a project in Electron', async () => {
	const profile = await mkdtemp(join(tmpdir(), 'novelive-share-ui-'))
	try {
		skipOnboarding(profile)
		const app = await electron.launch({
			executablePath: require('electron'),
			args: ['apps/desktop', `--user-data-dir=${profile}`],
			env: { ...process.env, ELECTRON_RENDERER_URL: '', NL_REPLAY: 'strict' },
		})
		try {
			const desktop = await app.firstWindow()
			await expect(desktop).toHaveURL(/^file:.*\/out\/renderer\/index\.html$/)
			const [page] = await Promise.all([
				app.waitForEvent('window'),
				app.evaluate(({ BrowserWindow }) => {
					const window = new BrowserWindow({ width: 1100, height: 800 })
					void window.loadURL('about:blank')
				}),
			])
			const requests: ShareRequest[] = []
			await page.exposeFunction(
				'recordShareRequest',
				(request: ShareRequest) => {
					requests.push(request)
				},
			)
			await page.addInitScript(
				({
					workId,
					title,
					volumeId,
					projectRoot,
					packagePath,
					exportPath,
					copyPath,
					results,
				}) => {
					let picked = 0
					let destinationPicked = 0
					let exports = 0
					Object.assign(window, {
						novelive: {
							call(command: string) {
								const data = {
									'library.list': {
										works: [
											{
												workId,
												title,
												published: 1,
												chapters: 1,
												reviewPending: false,
												imported: false,
												lastActivityAt: 0,
											},
										],
										unreadable: [],
									},
									'production.get': {
										workId,
										title,
										exportTarget: { projectRoot, volumeId },
										phase: 'done',
										chapters: [],
										visual: null,
									},
									'production.getQueue': {
										active: null,
										queued: [],
										inactive: [],
									},
								}
								return {
									promise: Promise.resolve(data[command as keyof typeof data]),
									cancel() {},
								}
							},
							on: () => () => {},
							pickFiles: async (kind: string) =>
								kind === 'package'
									? [
											++picked === 1
												? '/import/unsupported.novelive'
												: packagePath,
										]
									: [],
							pickPackageDestination: async () =>
								++destinationPicked === 1 ? null : exportPath,
							pickFolder: async () => copyPath,
							host: {
								appState: async () => ({ creator: 'ready' }),
								share: {
									async call(request: ShareRequest) {
										await (
											window as unknown as {
												recordShareRequest(request: ShareRequest): Promise<void>
											}
										).recordShareRequest(request)
										if (
											request.operation === 'inspectImport' &&
											request.packagePath !== packagePath
										) {
											return {
												ok: false,
												error: {
													code: 'unsupported_format',
													message: '不支持此作品包格式',
												},
											}
										}
										if (request.operation === 'export' && ++exports === 1) {
											return {
												ok: false,
												error: {
													code: 'write_failed',
													message: '无法写入作品包',
												},
											}
										}
										if (request.operation === 'inspectImport' && picked === 4) {
											return {
												ok: true,
												result: {
													operation: 'inspectImport',
													works: results.inspectImport.result.works.map(
														(entry) =>
															entry.relation === 'update'
																? {
																		...entry,
																		relation: 'older',
																		installedVersion: 3,
																	}
																: entry.relation === 'new'
																	? {
																			...entry,
																			relation: 'current',
																			installedVersion: entry.work.version,
																		}
																	: entry,
													),
												},
											} satisfies ShareResponse
										}
										return results[request.operation]
									},
								},
							},
						},
					})
				},
				{
					workId,
					title,
					volumeId,
					projectRoot,
					packagePath,
					exportPath,
					copyPath,
					results,
				},
			)
			await page.goto(desktop.url())

			const pick = page.getByRole('button', { name: '导入作品包' })
			const preview = page.getByRole('dialog', { name: '导入作品包' })
			const glass = await page.evaluate(() =>
				getComputedStyle(document.documentElement)
					.getPropertyValue('--panel-70')
					.trim(),
			)
			await expect(pick).toHaveCSS('background-color', glass)
			await pick.click()
			// 错误横幅为本地化的人话文案（不直接展示后端原始消息），
			// 后端原始消息收进折叠的「详细信息」
			await expect(preview.getByRole('alert')).toContainText(
				'无法打开文件，格式不受支持。',
			)
			await preview.getByRole('button', { name: '详细信息' }).click()
			await expect(preview.getByText('不支持此作品包格式')).toBeVisible()
			await preview.getByRole('button', { name: '关闭' }).click()
			await pick.click()
			await expect(preview.getByText('v1 → v2 · 可更新')).toBeVisible()
			await expect(
				preview.getByText('不会替换', { exact: false }),
			).toBeVisible()
			await page.keyboard.press('Escape')
			await expect(preview).toBeHidden()
			expect(requests.map((request) => request.operation)).toEqual([
				'inspectImport',
				'inspectImport',
			])
			await pick.click()
			await preview.getByRole('button', { name: '确认导入与更新' }).click()
			await expect(preview.getByRole('status')).toHaveText(
				'已导入或更新 2 部作品。',
			)
			expect(requests.at(-1)).toEqual({
				operation: 'import',
				packagePath,
				approvedUpdates: [{ workId, installedVersion: 1, incomingVersion: 2 }],
				operationId: expect.any(String),
			})
			await preview.getByRole('button', { name: '导入为工程' }).click()
			// SHR-2：导入为工程完成后状态里带「打开工程」链接——断言完整文本
			// 包含链接文字（状态 + 链接同一 status 容器）。
			await expect(preview.getByRole('status')).toContainText(
				'已导入为新工程，可以在我的工程中编辑。',
			)
			await expect(
				preview.getByRole('status').getByRole('button', { name: '打开工程' }),
			).toBeVisible()
			expect(requests.at(-1)).toEqual({
				operation: 'importAsProject',
				packagePath,
				destination: copyPath,
				operationId: expect.any(String),
			})
			await preview.getByRole('button', { name: '关闭' }).click()

			await pick.click()
			await expect(preview.getByText('v1 · 已导入')).toBeVisible()
			await expect(
				preview.getByText('v2 · 已安装较新的 v3，不会替换'),
			).toBeVisible()
			await expect(
				preview.getByRole('button', { name: '确认导入与更新' }),
			).toBeHidden()
			await preview
				.getByRole('button', { name: '导入为工程' })
				.click({ timeout: 5000 })
			await expect(preview.getByRole('status')).toContainText(
				'已导入为新工程，可以在我的工程中编辑。',
			)
			expect(requests.at(-1)).toEqual({
				operation: 'importAsProject',
				packagePath,
				destination: copyPath,
				operationId: expect.any(String),
			})
			await preview.getByRole('button', { name: '关闭' }).click()

			await page.getByRole('tab', { name: '我的工程' }).click()
			await page.getByRole('link', { name: title }).click()
			await page.getByRole('button', { name: '更多', exact: true }).click()
			await page.getByRole('menuitem', { name: '导出作品包' }).click()
			const dialog = page.getByRole('dialog', { name: '导出作品包' })
			const review = dialog.getByRole('button', { name: '检查导出内容' })
			await expect(
				dialog.getByRole('radio', { name: '单部作品' }),
			).toBeChecked()
			await expect(
				dialog.getByRole('checkbox', { name: '包含原文' }),
			).not.toBeChecked()
			await review.click()
			await expect(dialog.getByText('需要处理的第一章')).toBeVisible()
			expect(requests.at(-1)).toEqual({
				operation: 'previewExport',
				projectRoot,
				scope: { level: 'work', volumeId, workId },
				includeSource: false,
			})
			await dialog.getByRole('radio', { name: '整卷', exact: true }).check()
			await expect(dialog.getByText('需要处理的第一章')).toBeHidden()
			await review.click()
			await expect(dialog.getByText('需要处理的第一章')).toBeVisible()
			expect(requests.at(-1)).toEqual({
				operation: 'previewExport',
				projectRoot,
				scope: { level: 'volume', volumeId },
				includeSource: false,
			})
			await dialog.getByRole('radio', { name: '整个系列' }).check()
			await dialog.getByRole('checkbox', { name: '包含原文' }).check()
			await review.click()
			await expect(dialog.getByText('需要处理的第一章')).toBeVisible()
			const exportButton = dialog.getByRole('button', {
				name: '导出 .novelive',
			})
			await exportButton.click()
			await expect(exportButton).toBeEnabled()
			expect(requests.some((request) => request.operation === 'export')).toBe(
				false,
			)
			await expect(dialog.getByText('已导出', { exact: false })).toBeHidden()
			await exportButton.click()
			await expect(dialog.getByRole('alert')).toContainText(
				'无法写入文件，请检查磁盘空间和文件夹权限。',
			)
			await expect(dialog.getByText('已导出', { exact: false })).toBeHidden()
			await exportButton.click()
			await expect(dialog.getByRole('status')).toHaveText(
				'已导出 1 部作品（v2）。',
			)
			expect(requests.slice(-3)).toEqual([
				{
					operation: 'previewExport',
					projectRoot,
					scope: { level: 'series' },
					includeSource: true,
				},
				{
					operation: 'export',
					projectRoot,
					scope: { level: 'series' },
					includeSource: true,
					destination: exportPath,
					operationId: expect.any(String),
				},
				{
					operation: 'export',
					projectRoot,
					scope: { level: 'series' },
					includeSource: true,
					destination: exportPath,
					operationId: expect.any(String),
				},
			])
			await dialog.getByRole('button', { name: '关闭' }).click()

			const bundle = await build({
				configFile: false,
				logLevel: 'silent',
				define: { 'process.env.NODE_ENV': JSON.stringify('production') },
				build: {
					write: false,
					lib: {
						entry: fileURLToPath(
							new URL('../fixtures/m5-legacy-saves.tsx', import.meta.url),
						),
						name: 'legacySavesFixture',
						formats: ['iife'],
					},
				},
			})
			const [output] = Array.isArray(bundle) ? bundle : [bundle]
			if (!output || !('output' in output))
				throw new Error('Missing legacy saves fixture output')
			const fixture = output.output.find((entry) => entry.type === 'chunk')
			if (!fixture) throw new Error('Missing legacy saves fixture bundle')
			for (const asset of output.output) {
				if (asset.type === 'asset' && asset.fileName.endsWith('.css'))
					await page.addStyleTag({ content: String(asset.source) })
			}
			await page.addScriptTag({ content: fixture.code })
			const legacy = page.getByRole('region', { name: '旧版本存档' })
			await expect(legacy).toBeVisible()
			const deleteSave = legacy.getByRole('button', {
				name: '删除版本 1 的存档 1',
			})
			const deleteActions = legacy.locator('.row-actions', {
				has: page.getByRole('button', { name: '删除版本 1 的存档 1' }),
			})
			await legacy.getByRole('heading', { name: '旧版本存档' }).hover()
			await expect(deleteActions).toHaveCSS('opacity', '0')
			await deleteSave.hover()
			await expect(deleteActions).toHaveCSS('opacity', '1')
			await legacy.getByRole('heading', { name: '旧版本存档' }).hover()
			await deleteSave.focus()
			await expect(deleteActions).toHaveCSS('opacity', '1')
			await deleteSave.press('Enter')
			const confirmOne = page.getByRole('dialog', { name: '删除这个存档？' })
			await expect(confirmOne).toBeVisible()
			await confirmOne.getByRole('button', { name: '取消' }).click()
			await expect(
				legacy.getByRole('region', { name: '旧版本的存档（版本 1）' }),
			).toBeVisible()
			await legacy.getByRole('button', { name: '删除版本 1 的存档 1' }).click()
			await confirmOne
				.getByRole('button', { name: '删除', exact: true })
				.click()
			await expect(
				legacy.getByRole('region', { name: '旧版本的存档（版本 1）' }),
			).toBeHidden()
			await expect(
				legacy.getByRole('region', { name: '旧版本的存档（版本 2）' }),
			).toBeVisible()
			await expect(page.locator('[data-removed]')).toHaveAttribute(
				'data-removed',
				JSON.stringify({
					workId: 'work',
					version: 1,
					slot: { kind: 'manual', slot: 1 },
				}),
			)
			await legacy.getByRole('button', { name: '全部删除' }).click()
			const confirmAll = page.getByRole('dialog', { name: '全部删除' })
			await expect(confirmAll).toBeVisible()
			await confirmAll
				.getByRole('button', { name: '全部删除', exact: true })
				.click()
			await expect(
				page.getByRole('region', { name: '旧版本存档' }),
			).toHaveCount(0)
			await expect(page.locator('[data-removed]')).toHaveAttribute(
				'data-removed',
				JSON.stringify({
					workId: 'work',
					version: 2,
					slot: { kind: 'manual', slot: 1 },
				}),
			)
			await expect(
				page.getByRole('button', { name: '读取存档 1', exact: true }),
			).toBeEnabled()
		} finally {
			await app.close()
		}
	} finally {
		await rm(profile, { recursive: true, force: true })
	}
})

// SHR-1/2：长操作的进度条与取消——mock 宿主延迟响应并推送 share.progress
// 事件，验证进度文案随真实计数更新、取消按钮发出 cancel 操作、操作以
// cancelled 结束后弹窗回到可重试状态而不是卡死或假装成功。
test('M5 share progress events drive the bar and cancel aborts the operation', async () => {
	const profile = await mkdtemp(join(tmpdir(), 'novelive-share-progress-'))
	try {
		skipOnboarding(profile)
		const app = await electron.launch({
			executablePath: require('electron'),
			args: ['apps/desktop', `--user-data-dir=${profile}`],
			env: { ...process.env, ELECTRON_RENDERER_URL: '', NL_REPLAY: 'strict' },
		})
		try {
			const desktop = await app.firstWindow()
			await expect(desktop).toHaveURL(/^file:.*\/out\/renderer\/index\.html$/)
			const [page] = await Promise.all([
				app.waitForEvent('window'),
				app.evaluate(({ BrowserWindow }) => {
					const window = new BrowserWindow({ width: 1100, height: 800 })
					void window.loadURL('about:blank')
				}),
			])
			const requests: ShareRequest[] = []
			await page.exposeFunction(
				'recordShareRequest',
				(request: ShareRequest) => {
					requests.push(request)
				},
			)
			await page.addInitScript(
				({ workId, title, volumeId, projectRoot, exportPath, packagePath }) => {
					type Handler = (progress: {
						operationId: string
						operation: string
						stage: string
						entriesDone: number
						entriesTotal: number | null
						bytesDone: number | null
						bytesTotal: number | null
					}) => void
					const handlers = new Set<Handler>()
					// 取消与长操作的完成必须按宿主真实时序联动：cancel 到达时
					// 中止在途操作（这里直接放行等待中的 Promise），绝不靠
					// 固定延时碰巧排在取消之后。
					const aborts = new Map<string, () => void>()
					Object.assign(window, {
						novelive: {
							call(command: string) {
								const data = {
									'library.list': {
										works: [
											{
												workId,
												title,
												published: 1,
												chapters: 1,
												reviewPending: false,
												imported: false,
												lastActivityAt: 0,
											},
										],
										unreadable: [],
									},
									'production.get': {
										workId,
										title,
										exportTarget: { projectRoot, volumeId },
										phase: 'done',
										chapters: [],
										visual: null,
									},
									'production.getQueue': {
										active: null,
										queued: [],
										inactive: [],
									},
								}
								return {
									promise: Promise.resolve(data[command as keyof typeof data]),
									cancel() {},
								}
							},
							on: () => () => {},
							pickFiles: async (kind: string) =>
								kind === 'package' ? [packagePath] : [],
							pickPackageDestination: async () => exportPath,
							pickFolder: async () => '/projects/copy',
							host: {
								appState: async () => ({ creator: 'ready' }),
								share: {
									async call(request: ShareRequest) {
										await (
											window as unknown as {
												recordShareRequest(request: ShareRequest): Promise<void>
											}
										).recordShareRequest(request)
										if (request.operation === 'cancel') {
											const release = aborts.get(request.operationId)
											aborts.delete(request.operationId)
											release?.()
											return {
												ok: true,
												result: {
													operation: 'cancel',
													found: Boolean(release),
												},
											}
										}
										if (
											request.operation === 'export' ||
											request.operation === 'import'
										) {
											// 长操作：推送真实进度的中途快照，等待测试侧取消后
											// 以 cancelled 结束——与宿主真实行为（中止写流、清理
											// 半成品、原请求以 cancelled 返回）同一条契约。
											const { operationId } = request
											if (operationId)
												for (const handler of handlers)
													handler({
														operationId,
														operation: request.operation,
														stage:
															request.operation === 'export'
																? 'writing'
																: 'extracting',
														entriesDone: 3,
														entriesTotal: 10,
														bytesDone: null,
														bytesTotal: null,
													})
											const gate = Promise.withResolvers<void>()
											if (operationId) aborts.set(operationId, gate.resolve)
											else gate.resolve()
											await gate.promise
											return {
												ok: false,
												error: { code: 'cancelled', message: '已取消。' },
											}
										}
										if (request.operation === 'previewExport')
											return {
												ok: true,
												result: { operation: 'previewExport', warnings: [] },
											}
										if (request.operation === 'inspectImport')
											return {
												ok: true,
												result: {
													operation: 'inspectImport',
													works: [
														{
															relation: 'new',
															work: { workId: 'new-work', version: 1 },
															title: '新作品',
														},
													],
												},
											}
										throw new Error(`unexpected ${request.operation}`)
									},
									onProgress(handler: Handler) {
										handlers.add(handler)
										return () => {
											handlers.delete(handler)
										}
									},
								},
							},
						},
					})
				},
				{ workId, title, volumeId, projectRoot, exportPath, packagePath },
			)
			await page.goto(desktop.url())

			// 导出：进度条按真实条目计数更新，取消发出 cancel 操作并以
			// cancelled 结束——弹窗不留错误、不归档为成功，可重新导出。
			await page.getByRole('tab', { name: '我的工程' }).click()
			await page.getByRole('link', { name: title }).click()
			await page.getByRole('button', { name: '更多', exact: true }).click()
			await page.getByRole('menuitem', { name: '导出作品包' }).click()
			const dialog = page.getByRole('dialog', { name: '导出作品包' })
			await dialog.getByRole('button', { name: '检查导出内容' }).click()
			await expect(
				dialog.getByText('检查完成，没有使用占位图的章节。'),
			).toBeVisible()
			await dialog.getByRole('button', { name: '导出 .novelive' }).click()
			await expect(dialog.getByRole('status')).toContainText(
				'正在导出… 3 / 10 个文件',
			)
			const progressbar = dialog.getByRole('progressbar')
			await expect(progressbar).toBeVisible()
			await dialog.getByRole('button', { name: '取消导出' }).click()
			await expect(dialog.getByRole('status')).toContainText('检查完成', {
				timeout: 8000,
			})
			const cancelRequest = requests.find(
				(request) => request.operation === 'cancel',
			)
			expect(cancelRequest).toBeTruthy()
			const exportRequest = requests.find(
				(request) => request.operation === 'export',
			) as Extract<ShareRequest, { operation: 'export' }> | undefined
			expect(exportRequest?.operationId).toBeTruthy()
			expect(
				cancelRequest &&
					'operationId' in cancelRequest &&
					cancelRequest.operationId,
			).toBe(exportRequest?.operationId)
			// 取消不是错误也不是成功：没有错误横幅，没有「已导出」假成功。
			await expect(dialog.getByRole('alert')).toBeHidden()
			await expect(dialog.getByText('已导出', { exact: false })).toBeHidden()
			await expect(
				dialog.getByRole('button', { name: '导出 .novelive' }),
			).toBeEnabled()
			await dialog.getByRole('button', { name: '关闭' }).click()

			// 导入：同一契约——复制/解压进度、取消、结束后不留假成功。
			await page.getByRole('link', { name: '书库' }).click()
			await page.getByRole('button', { name: '导入作品包' }).click()
			const preview = page.getByRole('dialog', { name: '导入作品包' })
			await expect(preview.getByText('《新作品》')).toBeVisible()
			await preview.getByRole('button', { name: '导入' }).click()
			await expect(preview.getByRole('status')).toContainText(
				'正在导入… 3 / 10 个文件',
			)
			await preview.getByRole('button', { name: '取消导入' }).click()
			await expect(preview.getByText('《新作品》')).toBeVisible({
				timeout: 8000,
			})
			await expect(preview.getByRole('alert')).toBeHidden()
			await expect(
				preview.getByText('已导入或更新', { exact: false }),
			).toBeHidden()
			await expect(preview.getByRole('button', { name: '导入' })).toBeEnabled()
		} finally {
			await app.close()
		}
	} finally {
		await rm(profile, { recursive: true, force: true })
	}
})
