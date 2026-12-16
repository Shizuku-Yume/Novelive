import { constants } from 'node:fs'
import { access, mkdir, rm, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
	_electron,
	type ElectronApplication,
	expect,
	test,
} from '@playwright/test'
import sharp from 'sharp'
import {
	assertCredentialSafety,
	enterSecret,
	realRunDirectory,
} from './credential-safety'
import { RealEvidence } from './evidence'

const root = fileURLToPath(new URL('../..', import.meta.url))
const desktop = join(root, 'apps/desktop')
const requireDesktop = createRequire(join(desktop, 'package.json'))

test('设置页凭据输入与截图遮罩只使用 dummy 数据', async () => {
	assertCredentialSafety(test.info())
	const url = 'https://dummy-provider.invalid/v1'
	const key = 'NL_DUMMY_CREDENTIAL_ONLY_7d8f9165'
	const previousUrl = process.env.NL_IMAGE_BASE_URL
	const previousKey = process.env.NL_IMAGE_API_KEY
	const run = join(realRunDirectory(), 'dummy-profile')
	const home = join(run, 'home')
	const userData = join(run, 'user-data')
	const evidenceDir = resolve(
		process.env.NL_REAL_EVIDENCE || '/tmp/ac-14/RealPath/evidence',
	)
	const packaged = process.env.NL_REAL_APP
	const executablePath = packaged
		? resolve(packaged, 'novelive')
		: String(requireDesktop('electron'))
	let app: ElectronApplication | undefined
	try {
		await mkdir(evidenceDir, { recursive: true })
		await mkdir(join(home, 'Documents'), { recursive: true })
		await mkdir(join(home, '.config'), { recursive: true })
		await writeFile(
			join(home, '.config', 'user-dirs.dirs'),
			'XDG_DOCUMENTS_DIR="$HOME/Documents"\n',
		)
		await access(executablePath, constants.X_OK)
		if (!packaged) await access(join(desktop, 'out/main/index.js'))
		const env: NodeJS.ProcessEnv = {
			...process.env,
			HOME: home,
			XDG_CONFIG_HOME: join(home, '.config'),
			XDG_DATA_HOME: join(home, '.local/share'),
			XDG_CACHE_HOME: join(home, '.cache'),
			XDG_STATE_HOME: join(home, '.local/state'),
		}
		for (const name of Object.keys(env))
			if (/^(?:NL_|ELECTRON_RENDERER_URL$)/.test(name)) delete env[name]
		app = await _electron.launch({
			executablePath,
			args: [
				...(packaged ? [] : [desktop]),
				'--no-sandbox',
				`--user-data-dir=${userData}`,
				'--lang=zh-CN',
			],
			env: { ...env, HOME: home, XDG_CONFIG_HOME: join(home, '.config') },
			timeout: 25_000,
			artifactsDir: process.env.TMPDIR,
		})
		const page = await app.firstWindow({ timeout: 15_000 })
		await app.evaluate(({ BrowserWindow }) =>
			BrowserWindow.getAllWindows()[0].setContentSize(1400, 900),
		)
		await page.locator('html').evaluate((html) => {
			html.setAttribute('lang', 'zh-CN')
			location.hash = '#/settings/models'
		})
		await expect(
			page.getByRole('button', { name: '添加供应商', exact: true }).first(),
		).toBeVisible({ timeout: 30_000 })
		await page
			.getByRole('button', { name: '添加供应商', exact: true })
			.first()
			.click()
		const dialog = page.getByRole('dialog', { name: '添加供应商' })
		await dialog.getByLabel('供应商名称').fill('仅用于凭据遮罩验证')
		await dialog.getByLabel('接入点格式').selectOption('openai-completions')
		const endpoint = dialog.getByLabel('接口地址')
		const apiKey = dialog.getByLabel('API 密钥')
		await enterSecret(endpoint, url)
		await enterSecret(apiKey, key)
		const endpointBox = await endpoint.boundingBox()
		if (!endpointBox) throw new Error('未找到供应商地址输入框的屏幕范围。')
		process.env.NL_IMAGE_BASE_URL = url
		process.env.NL_IMAGE_API_KEY = key
		const evidence = new RealEvidence(evidenceDir)
		const entered = await page.evaluate(
			({ url, key }) =>
				[...document.querySelectorAll<HTMLInputElement>('input')].some(
					(input) => input.value === url,
				) &&
				[...document.querySelectorAll<HTMLInputElement>('input')].some(
					(input) => input.value === key,
				),
			{ url, key },
		)
		expect(entered).toBe(true)
		const screenshot = await evidence.screenshot(page, 'dummy-credential-mask')
		const keyBox = await apiKey.boundingBox()
		if (!keyBox) throw new Error('未找到 API Key 输入框的屏幕范围。')
		const pixelAt = async (box: NonNullable<typeof endpointBox>) => [
			...(await sharp(screenshot)
				.extract({
					left: Math.floor(box.x + box.width / 2),
					top: Math.floor(box.y + box.height / 2),
					width: 1,
					height: 1,
				})
				.removeAlpha()
				.raw()
				.toBuffer()),
		]
		expect(await pixelAt(endpointBox)).toEqual([255, 0, 255])
		expect(await pixelAt(keyBox)).toEqual([255, 0, 255])
		evidence.steps.push(
			`仅用于验证的 dummy 地址与 Key 已经进入设置页输入框；两项敏感输入均被遮罩的截图：${screenshot}`,
		)
	} finally {
		if (previousUrl === undefined) delete process.env.NL_IMAGE_BASE_URL
		else process.env.NL_IMAGE_BASE_URL = previousUrl
		if (previousKey === undefined) delete process.env.NL_IMAGE_API_KEY
		else process.env.NL_IMAGE_API_KEY = previousKey
		await app?.close()
		await rm(run, { recursive: true, force: true })
	}
})
