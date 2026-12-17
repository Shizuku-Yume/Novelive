import { ok } from 'node:assert/strict'
import { once } from 'node:events'
import { readFile, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { createRequire } from 'node:module'
import { join } from 'node:path'
import { expect, test } from '@playwright/test'
import { withLibrary } from './support/library-window'

test('打包版 · 关于、许可、自动与手动检查更新', async () => {
	test.skip(!process.env.NL_M5_EXECUTABLE, '需要真实桌面包')
	const path = process.env.NL_M5_UPDATE_METADATA
	ok(path, 'NL_M5_UPDATE_METADATA')
	const metadata = await readFile(path, 'utf8')
	const require = createRequire(import.meta.url)
	const {
		version,
	}: { version: string } = require('../../apps/desktop/package.json')
	const info: { version: string; files: { url: string }[] } =
		require('js-yaml').load(metadata)
	expect(info.version).toBe(version)

	let feed = metadata
	let checks = 0
	const downloads: string[] = []
	const server = createServer((req, res) => {
		const resource = req.url?.split('?')[0]
		if (
			req.method === 'GET' &&
			resource &&
			/^\/latest(?:-mac|-linux(?:-\w+)?)?\.yml$/.test(resource)
		) {
			checks++
			res.writeHead(200, { 'Cache-Control': 'no-store' }).end(feed)
		} else {
			downloads.push(`${req.method} ${req.url}`)
			res.writeHead(404).end()
		}
	})

	const previous = process.env.NL_UPDATE_URL
	let manualPromptMessage: string | undefined
	let manualPromptUrl: string | undefined
	server.listen(0, '127.0.0.1')
	try {
		await once(server, 'listening')
		const address = server.address()
		ok(address && typeof address !== 'string')
		const base = `http://127.0.0.1:${address.port}/`
		process.env.NL_UPDATE_URL = base
		await withLibrary(async ({ app, page }) => {
			ok(app)
			const native = await app.evaluateHandle(({ app, dialog, shell }) => {
				const paths: string[] = []
				const messages: string[] = []
				const urls: string[] = []
				type Prompt = Parameters<typeof dialog.showMessageBox>[0]
				dialog.showMessageBox = async (
					...args: [Prompt] | [unknown, Prompt]
				) => {
					const options = args.length === 1 ? args[0] : args[1]
					messages.push(options.message)
					return {
						response: options.buttons?.[1] === '打开下载' ? 1 : 0,
						checkboxChecked: false,
					}
				}
				shell.openPath = async (path) => {
					paths.push(path)
					return ''
				}
				shell.openExternal = async (url) => {
					urls.push(url)
				}
				return {
					packaged: app.isPackaged,
					version: app.getVersion(),
					resources: process.resourcesPath,
					paths,
					messages,
					urls,
				}
			})
			const state = await native.jsonValue()
			expect(state).toMatchObject({ packaged: true, version })
			await expect.poll(() => checks).toBe(1)
			await page.getByRole('link', { name: '设置', exact: true }).click()
			await page.getByTestId('nav-about').click()
			const about = page.getByTestId('settings-content')
			await expect(about.getByText(version, { exact: true })).toBeVisible()
			for (const label of ['开源许可', '第三方许可']) {
				await about
					.getByText(label, { exact: true })
					.locator('../..')
					.getByRole('button', { name: '打开', exact: true })
					.click()
			}
			const licenses = ['LICENSE.txt', 'THIRD_PARTY_NOTICES.txt'].map((name) =>
				join(state.resources, 'licenses', name),
			)
			await expect
				.poll(async () => (await native.jsonValue()).paths)
				.toEqual(licenses)
			expect(await readFile(licenses[0], 'utf8')).toContain(
				'GNU AFFERO GENERAL PUBLIC LICENSE',
			)
			const notices = await readFile(licenses[1], 'utf8')
			expect(notices).toContain('LICENSES.chromium.html')
			expect(notices).toContain('electron-updater@')

			expect((await native.jsonValue()).messages).toEqual([])
			const check = about.getByRole('button', { name: '检查更新' })
			await check.click()
			const current = '已是最新版本。'
			await expect
				.poll(async () => (await native.jsonValue()).messages)
				.toEqual([current])
			expect(checks).toBe(2)
			if (process.platform === 'darwin') {
				const newer = `${Number(version.split('.')[0]) + 1}.0.0`
				feed = metadata.replace(/^version:.+$/m, `version: ${newer}`)
				const dmg = info.files.find(({ url }) => url.endsWith('.dmg'))
				ok(dmg)
				await check.click()
				await expect
					.poll(async () => (await native.jsonValue()).urls)
					.toEqual([new URL(dmg.url, base).href])
				const { messages, urls } = await native.jsonValue()
				expect(checks).toBe(3)
				expect(messages).toEqual([
					current,
					`版本 ${newer} 已可用，请手动下载。`,
				])
				manualPromptMessage = messages[1]
				manualPromptUrl = urls[0]
			}
			await native.dispose()
		})
	} finally {
		if (previous === undefined) delete process.env.NL_UPDATE_URL
		else process.env.NL_UPDATE_URL = previous
		await server[Symbol.asyncDispose]()
	}
	expect(downloads).toEqual([])
	if (process.env.NL_M5_PACKAGED_REPORT) {
		await writeFile(
			process.env.NL_M5_PACKAGED_REPORT,
			JSON.stringify(
				{
					version,
					checks,
					manualPromptMessage,
					manualPromptUrl,
					installerDownloadsAttempted: downloads.length,
				},
				null,
				2,
			),
		)
	}
})
