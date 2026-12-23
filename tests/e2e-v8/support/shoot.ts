import { mkdir, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { join } from 'node:path'
import {
	type CDPSession,
	type ElectronApplication,
	_electron as electron,
	expect,
	type Page,
} from '@playwright/test'
import sharp from 'sharp'
import { skipOnboarding } from '../../e2e/support/profile'

const require = createRequire(
	new URL('../../../apps/desktop/package.json', import.meta.url),
)

/**
 * v8 重建截图基建：真实 Electron（apps/desktop 已构建产物）+ 隔离
 * HOME/XDG/user-data-dir 临时档案。三档视口 × 亮/暗双主题截图矩阵写入
 * $NL_SHOTS_DIR，字体与可见图片就绪、两帧布局稳定后才拍摄。
 */

export const V8_VIEWPORTS = [
	{ label: '1280', width: 1280, height: 800 },
	{ label: '1440', width: 1440, height: 900 },
	{ label: '1920', width: 1920, height: 1080 },
] as const

export const V8_THEMES = ['light', 'dark'] as const
export type V8Theme = (typeof V8_THEMES)[number]

/**
 * 开发版与打包版共用隔离的 user-data-dir 和 XDG 目录。打包验收时，
 * macOS 复用验收脚本准备好钥匙串的 HOME，Windows 保留原环境。
 * skipOnboarding 让应用直接落在书库（`/`），随后等创作端就绪状态出现，
 * 保证 UI 与 creator 工具进程都完成启动。
 */
export async function launchV8Electron(
	profileDir: string,
	homeDir: string,
	options: { firstRun?: boolean; replay?: 'strict' | 'off' } = {},
): Promise<{ app: ElectronApplication; page: Page }> {
	if (!options.firstRun) skipOnboarding(profileDir)
	const xdgConfig = join(homeDir, '.config')
	const xdgData = join(homeDir, '.local', 'share')
	const documents = join(homeDir, 'Documents')
	await mkdir(xdgConfig, { recursive: true })
	await mkdir(xdgData, { recursive: true })
	await mkdir(documents, { recursive: true })
	await writeFile(
		join(xdgConfig, 'user-dirs.dirs'),
		`XDG_DOCUMENTS_DIR="${documents}"\n`,
	)

	const packaged = process.env.NL_M5_EXECUTABLE
	const args = ['--no-sandbox', `--user-data-dir=${profileDir}`]
	if (!packaged) args.unshift('apps/desktop')
	const env = { ...process.env }
	if (!packaged || process.platform === 'linux') env.HOME = homeDir
	else if (process.platform === 'darwin') env.HOME = env.NL_M5_HOME || homeDir
	if (packaged) env.NL_UPDATE_URL ||= 'http://127.0.0.1:1/'

	const app = await electron.launch({
		executablePath: packaged || require('electron'),
		args,
		env: {
			...env,
			ELECTRON_RENDERER_URL: '',
			NL_RECONNECT_MS: '250,500',
			NL_REPLAY: options.replay === 'off' ? '' : 'strict',
			XDG_CONFIG_HOME: xdgConfig,
			XDG_DATA_HOME: xdgData,
		},
	})
	try {
		const page = await app.firstWindow()
		await expect(
			page.getByRole('status').filter({ hasText: /创作端已就绪/ }),
		).toHaveText(/创作端已就绪/, { timeout: 25_000 })
		return { app, page }
	} catch (error) {
		await app.close()
		throw error
	}
}

/**
 * 把窗口内容区精确调到 width×height：
 * 1) 主进程侧放开尺寸约束后 setContentSize——xvfb 屏幕只有 1280×800，
 *    X11/无 WM 时窗口可以大于屏幕（parity 1400×900 已验证）；
 * 2) 若 X11 仍把窗口钳住（innerWidth/innerHeight 达不到目标），退回 CDP
 *    Emulation.setDeviceMetricsOverride，让渲染视口与截图输出严格等于
 *    width×height——page.screenshot 拍的是可视视口，与窗口物理边界无关。
 */
const cdpSessions = new WeakMap<Page, Promise<CDPSession>>()

function getCdpSession(page: Page): Promise<CDPSession> {
	let session = cdpSessions.get(page)
	if (!session) {
		session = page.context().newCDPSession(page)
		page.once('close', () => cdpSessions.delete(page))
		session.catch(() => cdpSessions.delete(page))
		cdpSessions.set(page, session)
	}
	return session
}

export async function resizeV8Window(
	app: ElectronApplication,
	page: Page,
	width: number,
	height: number,
): Promise<void> {
	const cdp = await getCdpSession(page)
	// 复用同一 CDP 会话清理上一次覆盖，避免残留会话在 page.reload() 后重放旧尺寸
	await cdp.send('Emulation.clearDeviceMetricsOverride').catch(() => undefined)
	const [contentWidth, contentHeight] = await app.evaluate(
		({ BrowserWindow }, size) => {
			const win = BrowserWindow.getAllWindows()[0]
			if (win.isMaximized()) win.unmaximize()
			win.setResizable(true)
			win.setMinimumSize(1, 1)
			// (0,0) 即清除最大尺寸约束，防止任何上限把大视口钳回屏幕内
			win.setMaximumSize(0, 0)
			win.setContentSize(size.width, size.height)
			return win.getContentSize()
		},
		{ width, height },
	)
	// X11 下无边框窗口尺寸恰等于屏幕（如 xvfb 1280×800）时会被钳成 1279×799；
	// 先看实际内容区尺寸，未达目标则直接走 CDP 覆盖，避免与延迟到达的 X11 尺寸竞态。
	const matched =
		contentWidth === width && contentHeight === height
			? await page
					.waitForFunction(
						([w, h]) => window.innerWidth === w && window.innerHeight === h,
						[width, height],
						{ timeout: 8_000 },
					)
					.then(() => true)
					.catch(() => false)
			: false
	if (!matched) {
		await cdp.send('Emulation.setDeviceMetricsOverride', {
			width,
			height,
			deviceScaleFactor: 1,
			mobile: false,
		})
		await page.waitForFunction(
			([w, h]) => window.innerWidth === w && window.innerHeight === h,
			[width, height],
			{ timeout: 8_000 },
		)
	}
}

/**
 * 拍摄前稳定：webfont 加载完、每个可见 <img> 真正加载成功并完成位图
 * 解码（error 一律当失败，绝不视为就绪）、再让两帧 requestAnimationFrame
 * 走完布局与 ResizeObserver 回调。
 */
export async function waitFontsAndImages(page: Page): Promise<void> {
	await page.evaluate(async () => {
		await document.fonts.ready
		const visible = [...document.querySelectorAll('img')].filter((img) => {
			if (img.getClientRects().length === 0) return false
			const style = getComputedStyle(img)
			return style.visibility !== 'hidden' && style.display !== 'none'
		})
		await Promise.all(
			visible.map(async (img) => {
				if (!img.complete) {
					const { promise, resolve, reject } = Promise.withResolvers<void>()
					img.addEventListener('load', () => resolve(), { once: true })
					img.addEventListener(
						'error',
						() => reject(new Error(`图片加载失败：${img.src}`)),
						{ once: true },
					)
					await promise
				}
				if (!img.complete || img.naturalWidth === 0) {
					throw new Error(
						`可见图片未成功加载（complete=${img.complete}, naturalWidth=${img.naturalWidth}）：${img.src}`,
					)
				}
				await img.decode()
			}),
		)
		const { promise, resolve } = Promise.withResolvers<void>()
		requestAnimationFrame(() => requestAnimationFrame(() => resolve()))
		await promise
	})
}

/** 直写 <html data-theme> 并等一帧应用——截图用的主题切换，不落配置。 */
export async function setTheme(page: Page, theme: V8Theme): Promise<void> {
	await page.evaluate((next) => {
		document.documentElement.dataset.theme = next
		const { promise, resolve } = Promise.withResolvers<void>()
		requestAnimationFrame(() => resolve())
		return promise
	}, theme)
}

/**
 * 一个界面名的完整截图矩阵：<dir>/<name>-<1280|1440|1920>-<light|dark>.png。
 * dir 默认取 $NL_SHOTS_DIR，为空则跳过拍摄（行为断言照常可跑）。
 * 每张写完用 sharp 断言像素尺寸与视口严格一致（fullPage 时高度 ≥ 视口）。
 */
export async function shootMatrix(
	app: ElectronApplication,
	page: Page,
	name: string,
	opts?: {
		dir?: string
		fullPage?: boolean
		viewports?: readonly { label: string; width: number; height: number }[]
	},
): Promise<void> {
	const dir = opts?.dir ?? process.env.NL_SHOTS_DIR
	if (!dir) return
	await mkdir(dir, { recursive: true })
	for (const viewport of opts?.viewports ?? V8_VIEWPORTS) {
		await resizeV8Window(app, page, viewport.width, viewport.height)
		for (const theme of V8_THEMES) {
			await setTheme(page, theme)
			await waitFontsAndImages(page)
			const file = join(dir, `${name}-${viewport.label}-${theme}.png`)
			await page.screenshot({
				path: file,
				animations: 'disabled',
				caret: 'hide',
				fullPage: opts?.fullPage,
			})
			const meta = await sharp(file).metadata()
			expect(meta.width).toBe(viewport.width)
			if (opts?.fullPage) {
				expect(meta.height).toBeGreaterThanOrEqual(viewport.height)
			} else {
				expect(meta.height).toBe(viewport.height)
			}
		}
	}
}
