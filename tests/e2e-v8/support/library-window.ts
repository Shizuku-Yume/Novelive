import { mkdir, mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve, sep } from 'node:path'
import {
	chromium,
	type ElectronApplication,
	expect,
	type Page,
} from '@playwright/test'
import react from '@vitejs/plugin-react'
import sharp from 'sharp'
import { createServer } from 'vite'
import { serveResource } from '../../../tools/dev-bridge/src/resources'
import { startDevBridge } from '../../../tools/dev-bridge/src/server'
import { viteFileUrl } from '../../../tools/dev-bridge/src/vite-url'
import {
	launchV8Electron,
	setTheme,
	shootMatrix,
	V8_THEMES,
	V8_VIEWPORTS,
	waitFontsAndImages,
} from './shoot'

export type LibraryWindow = {
	root: string
	page: Page
	app?: ElectronApplication
	shot: (name: string) => Promise<void>
	pick: (
		paths: string[],
		action: () => Promise<void>,
		save?: boolean,
	) => Promise<void>
	pending?: string[]
}

// One creator profile serves both project cache and InstalledPackages artifacts.
export async function openLibraryBrowser(
	root: string,
	executablePath: string,
	firstRun = false,
) {
	const cleanup: Array<() => Promise<unknown>> = []
	const close = async () => {
		for (const step of cleanup.reverse()) await step()
	}
	try {
		const dataDir = join(root, 'profile')
		let src = ''
		const server = await createServer({
			configFile: false,
			root: resolve('packages/ui'),
			server: { host: '127.0.0.1', port: 0, fs: { allow: [resolve('.')] } },
			plugins: [
				react(),
				{
					name: 'library-e2e',
					configureServer(server) {
						server.middlewares.use((req, res, next) => {
							if (req.url?.startsWith('/cache/'))
								void serveResource(join(dataDir, 'cache'), req, res).catch(next)
							else next()
						})
					},
					transformIndexHtml: {
						order: 'pre',
						handler: () => [
							{
								tag: 'script',
								attrs: { type: 'module', src },
								injectTo: 'head-prepend',
							},
						],
					},
				},
			],
		})
		await server.listen()
		cleanup.push(() => server.close())
		const url = server.resolvedUrls?.local[0]
		if (!url) throw new Error('No Vite address')
		const bridge = await startDevBridge({
			wsPort: 0,
			httpPort: 0,
			origin: new URL(url).origin,
			dataDir,
		})
		cleanup.push(() => bridge.close())
		src = `${viteFileUrl(new URL('./browser-library.ts', import.meta.url))}?ws=${bridge.wsPort}`
		const app = await chromium.launch({
			executablePath,
			args: [
				'--no-sandbox',
				'--disable-gpu',
				'--disable-dev-shm-usage',
				'--no-zygote',
				'--single-process',
			],
		})
		cleanup.push(() => app.close())
		const page = await app.newPage({ viewport: { width: 1440, height: 900 } })
		page.on('pageerror', (e) => console.error(e))
		page.on('console', (msg) => {
			if (msg.type() === 'error') console.error(msg.text())
		})
		const { bindLibraryHost } = await import('./library-host')
		const pending = await bindLibraryHost(page, dataDir, root)
		await page.goto(url + (firstRun ? '#/welcome' : '#/'))
		await expect(
			page.getByRole('status').filter({ hasText: /创作端已就绪/ }),
		).toHaveText(/创作端已就绪/, { timeout: 30000 })
		return { app, page, pending, close }
	} catch (error) {
		await close()
		throw error
	}
}

// 系统文档目录可能在临时目录之外，只移除本次独立档案记录的安装副本。
async function removeTestArchives(root: string, documents: string) {
	const index = join(root, 'profile', 'installed-works', 'library.json')
	const saved = await readFile(index, 'utf8').catch(
		(error: NodeJS.ErrnoException) => {
			if (error.code !== 'ENOENT') throw error
		},
	)
	if (saved === undefined) return
	const works: { installation: string }[] = JSON.parse(saved)
	const directory = join(documents, 'Novelive', '导入的作品')
	for (const id of new Set(works.map((work) => work.installation))) {
		expect(id).toMatch(
			/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
		)
		await rm(join(directory, `${id}.novelive`), { force: true })
	}
}

export async function withLibrary(
	run: (ctx: LibraryWindow) => Promise<void>,
	firstRun = false,
) {
	const root = await mkdtemp(join(tmpdir(), 'v8-library-'))
	const clean = new AsyncDisposableStack()
	clean.defer(() => rm(root, { recursive: true, force: true }))
	let page: Page
	let app: ElectronApplication | undefined
	let pending: string[] | undefined
	try {
		const executablePath = process.env.NL_CHROMIUM
		const packaged = process.env.NL_M5_EXECUTABLE
		if (executablePath && !packaged) {
			const browser = await openLibraryBrowser(root, executablePath, firstRun)
			page = browser.page
			pending = browser.pending
			clean.defer(browser.close)
		} else {
			const desktop = await launchV8Electron(
				join(root, 'profile'),
				join(root, 'home'),
				{ firstRun, replay: 'off' },
			)
			app = desktop.app
			page = desktop.page
			let documents: string | undefined
			clean.defer(() => {
				if (documents && !documents.startsWith(root + sep))
					return removeTestArchives(root, documents)
			})
			clean.defer(() => desktop.app.close())
			if (packaged)
				documents = await app.evaluate(({ app }) => app.getPath('documents'))
		}
		const shot = async (name: string) => {
			if (app) return shootMatrix(app, page, name)
			const dir = process.env.NL_SHOTS_DIR
			if (!dir) return
			await mkdir(dir, { recursive: true })
			for (const { width, height, label } of V8_VIEWPORTS) {
				await page.setViewportSize({ width, height })
				for (const theme of V8_THEMES) {
					await setTheme(page, theme)
					await waitFontsAndImages(page)
					const data = await page.screenshot({
						path: join(dir, `${name}-${label}-${theme}.png`),
						animations: 'disabled',
						caret: 'hide',
					})
					const meta = await sharp(data).metadata()
					expect([meta.width, meta.height]).toEqual([width, height])
				}
			}
		}
		const pick = async (
			paths: string[],
			action: () => Promise<void>,
			save = false,
		) => {
			if (!app) page.once('dialog', (dialog) => dialog.accept(paths.join(';')))
			else
				await app.evaluate(
					({ dialog }, { paths, save }) => {
						if (save)
							dialog.showSaveDialog = async () => ({
								canceled: false,
								filePath: paths[0],
							})
						else
							dialog.showOpenDialog = async () => ({
								canceled: false,
								filePaths: paths,
							})
					},
					{ paths, save },
				)
			await action()
		}
		page.setDefaultTimeout(12000)
		await run({ root, page, app, shot, pick, pending })
	} finally {
		await clean.disposeAsync()
	}
}
