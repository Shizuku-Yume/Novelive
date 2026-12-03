// Recording driver for the M2 gate cassette. Launches the real Electron app
// against the synthetic mock relay (relay.mjs) with NL_REPLAY=record and
// replays the exact user flow of tests/e2e/m2-gate.spec.ts through the UI,
// so every chat/production request is recorded with its real byte identity.
// Never contacts a provider. See README.md.

import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { _electron as electron, expect } from '@playwright/test'

const require = createRequire(
	new URL('../../../apps/desktop/package.json', import.meta.url),
)
const cassetteDirectory = resolve(new URL('.', import.meta.url).pathname)
const relayPort = 17357
const relayUrl = `http://127.0.0.1:${relayPort}/v1`

// Import fixture helpers (TypeScript) — tsx runs this file, so these compile.
const {
	revisionProject,
	directory,
	volumeId,
	chapterId,
	sceneId,
	instruction,
} = await import('../m2-revisions/fixture.ts')
const { configuration } = await import('../m1b-gate/fixture.ts')
const { skipOnboarding } = await import('../../../e2e/support/profile.ts')

function relayRequest(path) {
	return fetch(`http://127.0.0.1:${relayPort}${path}`).then((r) => r.json())
}

async function relayKinds(since = 0) {
	const { requests } = await relayRequest(`/__requests?since=${since}`)
	return requests
}

const child = spawn(process.execPath, [join(cassetteDirectory, 'relay.mjs')], {
	env: { ...process.env, NL_RELAY_PORT: String(relayPort) },
	stdio: ['ignore', 'pipe', 'inherit'],
})
await new Promise((resolveListen, reject) => {
	child.stdout.on('data', (data) => {
		if (String(data).includes('listening')) resolveListen()
	})
	child.on('exit', (code) => reject(new Error(`relay exited ${code}`)))
	setTimeout(() => reject(new Error('relay listen timeout')), 5000)
})

const root = await mkdtemp(join(tmpdir(), 'novelive-m2-gate-record-'))
const missingLog = join(root, 'missing-replay.txt')

let app
try {
	// Wipe the cassette so the recording is a clean regeneration.
	await rm(join(cassetteDirectory, 'cassette.jsonl'), { force: true })
	await rm(join(cassetteDirectory, 'cassette-files'), {
		recursive: true,
		force: true,
	})
	// One cassette directory per run: the recording reuses the committed
	// m2-revisions rows for the byte-identical painter and redraw requests by
	// seeding them into the recording directory; the seeds are stripped back
	// out once recording finishes so the committed cassette only carries the
	// rows this flow records itself.
	const seedRows = (await readFile(join(directory, 'cassette.jsonl'), 'utf8'))
		.trim()
		.split('\n')
	await writeFile(
		join(cassetteDirectory, 'cassette.jsonl'),
		`${seedRows.join('\n')}\n`,
	)

	const fixture = await revisionProject(root, {
		mode: 'strict',
		directory,
	})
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
	const { projectFiles } = await import('@novelive/format/model')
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
	skipOnboarding(profile)

	const usageCsv = join(root, 'usage.csv')
	await writeFile(usageCsv, '')

	const launch = () =>
		electron.launch({
			executablePath: require('electron'),
			args: ['apps/desktop', `--user-data-dir=${profile}`],
			env: {
				...process.env,
				ELECTRON_RENDERER_URL: '',
				NL_REPLAY: 'record',
				NL_CHAT_CASSETTE_DIR: cassetteDirectory,
				NL_PRODUCTION_CASSETTE_DIR: cassetteDirectory,
				NL_REPLAY_MISSING_LOG: missingLog,
				NL_IMAGE_BASE_URL: relayUrl,
				NL_IMAGE_API_KEY: 'synthetic-recording',
				NL_USAGE_CSV: usageCsv,
			},
		})
	app = await launch()
	// The window appears only after the main process finishes async secrets
	// setup (same ordering caveat as the spec): wait for it before resizing,
	// otherwise getAllWindows() is still empty and the resize throws.
	await app.firstWindow()
	await app.evaluate(({ BrowserWindow }) =>
		BrowserWindow.getAllWindows()[0].setContentSize(1440, 1000),
	)
	const dataDir = await app.evaluate(({ app }) => app.getPath('userData'))
	await mkdir(join(dataDir, 'projects'), { recursive: true })
	await writeFile(join(dataDir, 'projects', workId), projectDir)
	let page = await app.firstWindow()
	await expect(page.getByText('创作端已就绪')).toBeAttached()

	await page.evaluate(
		(patch) => window.novelive.call('config.update', patch).promise,
		{
			...configuration,
			models: {
				...configuration.models,
				// Every slot points at the mock relay: in record mode any request
				// the seeded cassette rows cannot serve is forwarded to its slot's
				// configured endpoint, so nothing may stay on the dead replay
				// placeholder origin. Request identities scrub the origin, so the
				// strict replay keys are unaffected.
				fast: {
					...configuration.models.fast,
					baseUrl: relayUrl,
					apiKey: 'synthetic-recording',
				},
				visual: {
					...configuration.models.visual,
					baseUrl: relayUrl,
					apiKey: 'synthetic-recording',
				},
				writing: {
					...configuration.models.writing,
					baseUrl: relayUrl,
					apiKey: 'synthetic-recording',
				},
				main: {
					...configuration.models.main,
					model: 'gemini-3.8-flash',
					contextWindow: 12_000,
					maxOutputTokens: 1024,
					baseUrl: relayUrl,
					apiKey: 'synthetic-recording',
				},
			},
		},
	)

	const openEditor = async () => {
		await page.evaluate((id) => {
			window.location.hash = `/work/${id}/edit`
		}, workId)
		await expect(page.getByText('这一场的句子', { exact: true })).toBeVisible()
		await expect(
			page.locator('.editor-sentence-trigger').filter({ hasText: '纸船' }),
		).toBeVisible()
		await page.getByRole('button', { name: '高级模式', exact: true }).click()
		await expect(page.getByRole('textbox', { name: '剧本文本' })).toContainText(
			'纸船',
		)
	}
	await openEditor()
	await page.getByRole('button', { name: '原文对照' }).click()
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
	await page.getByRole('button', { name: '快捷位置', exact: true }).click()
	await page.getByRole('menuitem').filter({ hasText: '暮色中' }).click()
	await page.getByRole('button', { name: '从当前句预览' }).click()
	await expect(page.locator('.nl-player-text')).toHaveText(
		'暮色中，一只纸船从桥下漂过。',
		{ useInnerText: true },
	)
	const script = page.getByRole('textbox', { name: '剧本文本' })
	await page.getByRole('button', { name: '注音', exact: true }).click()
	await expect(script).toContainText('{ruby よみ}{/ruby}')
	await page.getByRole('button', { name: '放弃修改', exact: true }).click()
	await expect(script).not.toContainText('{ruby')
	await page.getByRole('button', { name: '让 Agent 重写本场景' }).click()
	await page.getByRole('textbox', { name: '重写要求' }).fill(instruction)
	await page.getByRole('button', { name: '重写场景', exact: true }).click()
	const diffs = page.getByRole('region', { name: '重写差异' })
	await expect(diffs.getByRole('checkbox')).not.toHaveCount(0)
	for (const label of await diffs.locator('label').all()) await label.click()
	await expect(
		diffs.getByRole('button', { name: '应用勾选差异' }),
	).toBeDisabled()
	await diffs.locator('label').filter({ hasText: '慢慢' }).click()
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
			baseUrl: relayUrl,
			apiKey: 'synthetic-recording',
		},
	)
	await page.getByRole('button', { name: /^Novelive Agent Ctrl/ }).click()
	const agent = page.getByRole('complementary', { name: 'Novelive Agent' })
	const composer = agent.getByRole('textbox', {
		name: '给 Novelive Agent 发消息',
	})
	await expect(agent.getByText('无法读取会话')).toHaveCount(0)
	await expect(composer).toBeEnabled()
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
	// Collapse and reopen the agent panel, then apply the selected diff.
	await page.getByRole('button', { name: /^Novelive Agent Ctrl/ }).click()
	await page.getByRole('button', { name: /^Novelive Agent Ctrl/ }).click()
	await expect(chatDiff).toBeVisible()
	for (const label of await chatDiff.locator('label').all()) await label.click()
	await expect(
		chatDiff.getByRole('button', { name: '应用勾选差异' }),
	).toBeDisabled()
	await chatDiff
		.locator('ins', { hasText: '笛声' })
		.locator('..')
		.locator('label')
		.click()
	const beforeAgent = (await script.locator('.cm-line').allTextContents()).join(
		'\n',
	)
	await script.fill(beforeAgent.replace('桥下很安静', '未保存的桥下修改'))
	await chatDiff.getByRole('button', { name: '应用勾选差异' }).click()
	await expect(
		page.getByText('章节已更新，当前修改已保留；放弃修改后加载新版本'),
	).toBeVisible()
	await expect(script).toContainText('未保存的桥下修改')
	await page.getByRole('button', { name: /^Novelive Agent Ctrl/ }).click()
	await script.fill(beforeAgent)
	await expect(
		page.getByRole('button', { name: '放弃修改', exact: true }),
	).toBeEnabled()
	await page.getByRole('button', { name: '放弃修改', exact: true }).click()
	await expect(script).toContainText('笛声')
	await expect(script).toContainText('慢慢')
	await expect(script).not.toContainText('缓缓')
	await page.getByRole('button', { name: /^Novelive Agent Ctrl/ }).click()

	// Reopen the app (persistence check) — this matches the spec's relaunch.
	await app.close()
	app = await launch()
	page = await app.firstWindow()
	await app.evaluate(({ BrowserWindow }) =>
		BrowserWindow.getAllWindows()[0].setContentSize(1440, 1000),
	)
	await expect(page.getByText('创作端已就绪')).toBeAttached()
	await openEditor()
	await expect(page.getByRole('textbox', { name: '剧本文本' })).toContainText(
		'笛声',
	)
	await page.getByRole('button', { name: /^Novelive Agent Ctrl/ }).click()
	await expect(
		page.getByRole('status').filter({ hasText: '已确认' }).first(),
	).toBeVisible()
	await page.getByRole('button', { name: /^Novelive Agent Ctrl/ }).click()

	// Image redraw phase: reset config to the fixture defaults (image slot).
	await page.evaluate(
		(patch) => window.novelive.call('config.update', patch).promise,
		{
			...configuration,
			models: {
				...configuration.models,
				image: {
					...configuration.models.image,
					baseUrl: relayUrl,
					apiKey: 'synthetic-recording',
				},
				// The painter and visual-audit slots must stay on the mock relay
				// for the same reason as the main phase: cassette misses forward.
				fast: {
					...configuration.models.fast,
					baseUrl: relayUrl,
					apiKey: 'synthetic-recording',
				},
				visual: {
					...configuration.models.visual,
					baseUrl: relayUrl,
					apiKey: 'synthetic-recording',
				},
			},
		},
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
	await page.getByRole('button', { name: '保存当前句', exact: true }).click()
	await expect(
		page.getByRole('button', { name: '撤销', exact: true }),
	).toBeEnabled()
	// First redraw: direct replacement with instruction.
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
			{ timeout: 95_000, intervals: [100, 200, 500] },
		)
		.toBe(true)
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
			{ timeout: 30_000 },
		)
		.toBe(1)
	await page.getByRole('button', { name: '撤销', exact: true }).click()
	await expect(
		page.getByRole('textbox', { name: '剧本文本' }),
	).not.toContainText('依然')
	await expect(page.locator('canvas')).toBeVisible()
	await expect(page.locator('.nl-player-text')).toHaveText(
		'暮色里，一只纸船从桥下慢慢漂过。',
		{ useInnerText: true },
	)
	// Second redraw: two candidates, pick the second.
	await page.getByRole('button', { name: '重新生成立绘' }).click()
	await page.getByRole('menuitem', { name: '带要求重绘…' }).click()
	await page
		.getByRole('combobox', { name: '图片', exact: true })
		.selectOption('ada/uniform/neutral')
	await expect(
		page.getByRole('region', { name: '场景图片' }).getByRole('status'),
	).toHaveCount(0)
	await page.getByRole('textbox', { name: '重绘要求' }).fill('')
	await page.getByRole('button', { name: '多出几张再挑', exact: true }).click()
	const candidates = page.getByRole('region', { name: '候选图片' })
	await expect(candidates.getByRole('img')).toHaveCount(2, { timeout: 95_000 })
	await expect
		.poll(() =>
			candidates
				.getByRole('img')
				.evaluateAll((images) =>
					images.every((image) => image.naturalWidth > 0),
				),
		)
		.toBe(true)
	await candidates
		.getByRole('button', { name: '选择版本 2', exact: true })
		.click()
	await expect(candidates).toHaveCount(0)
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
			{ timeout: 30_000 },
		)
		.toBe(2)

	// Remaining steps exercise no further model calls, but keep driving to
	// match the spec's tail so the cassette covers the complete flow.
	await page.getByRole('button', { name: '快捷位置', exact: true }).click()
	await page.getByRole('menuitem').filter({ hasText: '桥下很安静' }).click()
	const reopenedScript = page.getByRole('textbox', { name: '剧本文本' })
	await reopenedScript.press('End')
	await reopenedScript.press('Home')
	await reopenedScript.press('ArrowRight')
	await reopenedScript.press('ArrowRight')
	await page.keyboard.insertText('{ruby はし}')
	await reopenedScript.press('ArrowRight')
	await page.keyboard.insertText('{/ruby}')
	await page.getByRole('button', { name: '保存当前句', exact: true }).click()
	await expect(
		page.getByRole('button', { name: '保存当前句', exact: true }),
	).toHaveCount(0)
	await page.getByRole('button', { name: '从当前句预览' }).click()
	const rubyReading = page.locator('.nl-text-display ruby rt').first()
	await expect(rubyReading).toHaveText('はし')
	await page.getByRole('button', { name: '撤销', exact: true }).click()
	await expect(reopenedScript).not.toContainText('{ruby')
	await page.getByLabel('场景', { exact: true }).selectOption('1')
	await page.getByRole('button', { name: '重新生成立绘' }).click()
	await page.getByRole('menuitem', { name: '带要求重绘…' }).click()
	await expect(
		page.getByRole('combobox', { name: '图片', exact: true }).locator('option'),
	).toHaveText('Ada · Uniform · Neutral')
	await page.keyboard.press('Escape')
	await page.getByRole('button', { name: '快捷位置', exact: true }).click()
	await page.getByRole('menuitem').filter({ hasText: '夜风吹过岸边' }).click()
	await page.getByRole('button', { name: '从当前句预览' }).click()
	await expect(page.locator('.nl-player-text')).toHaveText('夜风吹过岸边。', {
		useInnerText: true,
	})
	await page.getByRole('button', { name: '更多', exact: true }).click()
	await page.getByRole('menuitem', { name: '存为规则' }).click()
	await page.getByRole('textbox', { name: '规则内容' }).fill('保持水彩质感')
	await page.getByRole('button', { name: '保存规则', exact: true }).click()
	await expect(page.getByText('保持水彩质感')).toBeVisible()
	await page.keyboard.press('Escape')

	const missing = await readFile(missingLog, 'utf8').catch(() => '')
	assert.equal(missing, '', `missing replay entries:\n${missing}`)
	const kinds = await relayKinds()
	const agentCalls = kinds.filter((k) => k.kinds.includes('agent'))
	const imageCalls = kinds.filter((k) => k.kinds.includes('image'))
	console.log(
		`recorded requests: total=${kinds.length} agent=${agentCalls.length} image=${imageCalls.length}`,
	)
	assert.ok(
		agentCalls.length >= 2,
		`expected at least 2 agent chat calls, got ${agentCalls.length}`,
	)
	assert.ok(
		imageCalls.length >= 2,
		`expected at least 2 image calls, got ${imageCalls.length}`,
	)
	// Strip the seeded m2-revisions rows: rows the recording reused were
	// never re-recorded, so everything beyond the seeds is a row this flow
	// recorded itself.
	const seeded = new Set(seedRows)
	const recorded = (
		await readFile(join(cassetteDirectory, 'cassette.jsonl'), 'utf8')
	)
		.trim()
		.split('\n')
		.filter((line) => !seeded.has(line))
	await writeFile(
		join(cassetteDirectory, 'cassette.jsonl'),
		`${recorded.join('\n')}\n`,
	)
	console.log('M2 gate cassette recording complete.')
} finally {
	if (app) await app.close().catch(() => {})
	child.kill()
	await rm(root, { recursive: true, force: true })
}
