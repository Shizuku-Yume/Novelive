import { mkdir } from 'node:fs/promises'
import { join } from 'node:path'
import {
	chromium,
	expect,
	type Locator,
	type Page,
	type TestInfo,
} from '@playwright/test'
import sharp from 'sharp'
import { startW4OfflineModelServer } from '../../e2e/support/agent-crew-w4-mock-server'
import { openLibraryBrowser } from './library-window'
import { callCreator, createV8Project } from './project'
import {
	launchV8Electron,
	resizeV8Window,
	setTheme,
	V8_THEMES,
	V8_VIEWPORTS,
	waitFontsAndImages,
} from './shoot'

type Fixture = Awaited<ReturnType<typeof createV8Project>>
type Shot = (
	name: string,
	focalPoint?: Locator,
	verify?: (width: number) => Promise<void>,
) => Promise<void>
type Resize = (width: number, height: number) => Promise<void>
type Download = (
	trigger: () => Promise<void>,
) => Promise<{ fileName: string; path: string }>
type PendingDownloadHost = {
	__nlPendingDownload?: {
		done: Promise<{ fileName: string; path: string }>
		cancel(): void
	}
}
// Desktop is the default. Cloud CI may supply the real dev-bridge URL and
// Chromium executable. Both drivers use the identical renderer and assertions.
export async function onStudio(
	info: TestInfo,
	run: (
		page: Page,
		fixture: Fixture,
		shot: Shot,
		resize: Resize,
		download: Download,
	) => Promise<void>,
	source?: ((root: string) => Promise<string>) | string,
	fourth?: string | { libraryHost?: boolean },
) {
	const options = typeof fourth === 'object' && fourth !== null ? fourth : {}
	const projectTitle = typeof fourth === 'string' ? fourth : undefined
	const url = process.env.NL_STUDIO_WEB
	const root = info.outputPath('studio')
	await mkdir(root, { recursive: true })
	const chromiumPath = process.env.NL_CHROMIUM
	const host =
		options.libraryHost && chromiumPath
			? await openLibraryBrowser(root, chromiumPath)
			: url
				? await web(url)
				: await launchV8Electron(join(root, 'profile'), join(root, 'home'), {
						replay: 'off',
					})
	const { app, page } = host
	const errors: Error[] = []
	page.on('pageerror', (reason) => errors.push(reason))
	try {
		await expect(
			page.getByRole('status').filter({ hasText: /创作端已就绪/ }),
		).toHaveText(/创作端已就绪/, { timeout: 45000 })
		// 同一个 dev-bridge 可以跨用例保留书库。独立场景按本次导入的
		// 唯一书名进入，不把先前同名书的界面和新工作的契约读写混用。
		const baseTitle =
			projectTitle ?? (typeof source === 'string' ? source : '雾港夜色')
		const sourceFn = typeof source === 'function' ? source : undefined
		let title = baseTitle
		if (url) {
			const existing = await callCreator(page, 'library.list', {})
			const names = new Set(existing.works.map((work) => work.title))
			for (let i = 2; names.has(title); i++) title = `${baseTitle} ${i}`
		}
		const fixture = await createV8Project(
			page,
			root,
			sourceFn ? await sourceFn(root) : undefined,
			title,
		)
		const works = await callCreator(page, 'library.list', {})
		expect(works.works.map((work) => work.workId)).toEqual(
			expect.arrayContaining([fixture.workId, fixture.secondWorkId]),
		)
		expect(
			works.works.filter((w) => w.title === title).map((w) => w.workId),
		).toEqual([fixture.workId])
		await page.getByRole('button', { name: title, exact: true }).first().click()
		await page.getByTestId('open-studio').click()
		await expect(page.getByTestId('chapter-board')).toContainText('雨中的提灯')
		const resize: Resize = (width, height) =>
			'firstWindow' in app
				? resizeV8Window(app, page, width, height)
				: page.setViewportSize({ width, height })
		const download: Download = async (trigger) => {
			if (!('firstWindow' in app)) {
				const [item] = await Promise.all([
					page.waitForEvent('download'),
					trigger(),
				])
				const path = await item.path()
				if (!path) throw new Error('Playwright download produced no path')
				return { fileName: item.suggestedFilename(), path }
			}
			const downloadDir = join(root, 'downloads')
			await mkdir(downloadDir, { recursive: true })
			await app.evaluate(({ session }, dir) => {
				const { promise, resolve, reject } = Promise.withResolvers<{
					fileName: string
					path: string
				}>()
				const onDownload = (
					_event: Electron.Event,
					item: Electron.DownloadItem,
				) => {
					const fileName = item.getFilename()
					const safeName = fileName.replace(/[\\/]/g, '_')
					const dest = `${dir}/${Date.now()}-${safeName}`
					item.setSavePath(dest)
					item.once('done', (_doneEvent, status) => {
						if (status === 'completed') resolve({ fileName, path: dest })
						else reject(new Error(`Electron download failed: ${status}`))
					})
				}
				const timer = setTimeout(() => {
					session.defaultSession.off('will-download', onDownload)
					reject(new Error('Timed out waiting for Electron download'))
				}, 15_000)
				session.defaultSession.once('will-download', onDownload)
				;(globalThis as PendingDownloadHost).__nlPendingDownload = {
					done: promise.finally(() => clearTimeout(timer)),
					cancel: () => {
						clearTimeout(timer)
						session.defaultSession.off('will-download', onDownload)
					},
				}
			}, downloadDir)
			try {
				await trigger()
				return await app.evaluate(async () => {
					const host = globalThis as PendingDownloadHost
					const pending = host.__nlPendingDownload
					delete host.__nlPendingDownload
					if (!pending) throw new Error('Missing pending Electron download')
					return await pending.done
				})
			} catch (error) {
				await app
					.evaluate(() => {
						const host = globalThis as PendingDownloadHost
						host.__nlPendingDownload?.cancel()
						delete host.__nlPendingDownload
					})
					.catch(() => undefined)
				throw error
			}
		}
		await run(
			page,
			fixture,
			async (name, focalPoint, verify) => {
				await expect(page.locator('body')).not.toContainText(
					/\b[0-9a-f]{8}-[0-9a-f-]{27,}|\b(?:invalid_config|network_error|chapter_paint|model_stream_idle|asset_failure)\b|\{"[a-zA-Z]+":/,
				)

				const dir = process.env.NL_SHOTS_DIR
				if (!dir && !verify) return
				if (dir) await mkdir(dir, { recursive: true })
				for (const { width, height, label } of V8_VIEWPORTS) {
					await resize(width, height)
					if (!dir) {
						await waitFontsAndImages(page)
						await verify?.(width)
						continue
					}
					for (const theme of V8_THEMES) {
						await setTheme(page, theme)
						await waitFontsAndImages(page)
						await verify?.(width)
						if (focalPoint) {
							await focalPoint.scrollIntoViewIfNeeded()
							await expect(focalPoint).toBeInViewport()
						}
						const image = await page.screenshot({
							path: join(dir, name + '-' + label + '-' + theme + '.png'),
							animations: 'disabled',
							caret: 'hide',
						})
						expect(await sharp(image).metadata()).toMatchObject({
							width,
							height,
						})
					}
				}
			},
			resize,
			download,
		)
		expect(errors).toEqual([])
	} catch (reason) {
		console.error(await page.locator('body').textContent(), errors)
		await page.screenshot({ path: info.outputPath('failure.png') })
		throw reason
	} finally {
		if ('close' in host && typeof host.close === 'function') await host.close()
		else await app.close()
	}
}
async function web(url: string) {
	const app = await chromium.launch({
		executablePath: process.env.NL_CHROMIUM,
		args: [
			'--no-sandbox',
			'--disable-gpu',
			'--disable-dev-shm-usage',
			'--no-zygote',
			'--single-process',
		],
	})
	try {
		const page = await app.newPage({ viewport: { width: 1440, height: 900 } })
		await page.goto(url)
		return { app, page }
	} catch (reason) {
		await app.close()
		throw reason
	}
}

export async function localCrew(page: Page, baseUrl?: string) {
	const server = await startW4OfflineModelServer()
	try {
		await configureCrew(page, baseUrl ?? server.baseUrl)
		return server
	} catch (reason) {
		await server.close()
		throw reason
	}
}
export async function configureCrew(page: Page, baseUrl: string) {
	const text = { providerId: 'w4-local', modelId: 'w4-text-model' }
	const image = { providerId: 'w4-local', modelId: 'w4-image-model' }

	await callCreator(page, 'config.update', {
		providers: [
			{
				id: text.providerId,
				name: '本地离线模型',
				format: 'openai-completions',
				compat: 'openai',
				baseUrl: baseUrl + '/v1',
				apiKey: 'local-w4',
				models: [
					{
						id: text.modelId,
						name: '离线文字',
						kind: 'text',
						vision: true,
						contextWindow: 128000,
						maxOutputTokens: 4096,
					},
					{
						id: image.modelId,
						name: '离线画面',
						kind: 'image',
						quality: 'high',
						nativeMaxEdge: 1536,
						family: 'openai',
					},
				],
			},
		],
		assignments: {
			fast: text,
			main: text,
			writing: text,
			visual: text,
			image,
		},
	})
}
