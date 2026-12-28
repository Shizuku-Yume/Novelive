import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { expect, test } from '@playwright/test'
import { withLibrary } from './support/library-window'
import { openPlay } from './support/player-paths'
import {
	callCreator,
	createV8Project,
	installV8Work,
	publishV8Chapter,
} from './support/project'

// A single steady lab signal, one second of 16-bit mono PCM. No music fixture.
function calibrationWave(peak: number) {
	const rate = 24000
	const data = Buffer.alloc(44 + 2 * rate)
	data.write('RIFF')
	data.writeUInt32LE(data.length - 8, 4)
	data.write('WAVEfmt ', 8)
	data.writeUInt32LE(16, 16)
	data.writeUInt16LE(1, 20)
	data.writeUInt16LE(1, 22)
	data.writeUInt32LE(rate, 24)
	data.writeUInt32LE(rate * 2, 28)
	data.writeUInt16LE(2, 32)
	data.writeUInt16LE(16, 34)
	data.write('data', 36)
	data.writeUInt32LE(rate * 2, 40)
	for (let i = 0; i < rate; i++)
		data.writeInt16LE(
			Math.round(peak * Math.sin((2 * Math.PI * 997 * i) / rate)),
			44 + i * 2,
		)
	return data
}

test('Scene sound · 本地配乐从草稿、发布到离线重读，沿用静音和分路设置', async () => {
	test.skip(
		!!process.env.NL_CHROMIUM && !process.env.NL_M5_EXECUTABLE,
		'需要 Electron 的本地资源协议。',
	)
	test.setTimeout(240_000)
	await withLibrary(async ({ root, page, pick, app, shot }) => {
		if (!app) throw new Error('需要桌面播放器')
		const desktop = await app.browserWindow(page)
		const isolated = process.platform === 'linux' && !!process.env.PULSE_SINK
		// No test sink configured: mute just this window and inspect the real
		// decoder clock and Web Audio context, without replacing either API.
		if (!isolated)
			await desktop.evaluate((win) => win.webContents.setAudioMuted(true))
		const cdp = await page.context().newCDPSession(page)
		async function voices(prototype: 'HTMLAudioElement' | 'AudioContext') {
			const objectGroup = prototype
			try {
				const { result } = await cdp.send('Runtime.evaluate', {
					expression: `${prototype}.prototype`,
					objectGroup,
				})
				if (!result.objectId) throw new Error(prototype)
				const { objects } = await cdp.send('Runtime.queryObjects', {
					prototypeObjectId: result.objectId,
					objectGroup,
				})
				const count = await cdp.send('Runtime.callFunctionOn', {
					objectId: objects.objectId,
					functionDeclaration:
						prototype === 'HTMLAudioElement'
							? 'function () { return this.filter(m => !m.paused && m.volume > 0 && m.currentTime > 0).length }'
							: 'function () { return this.filter(c => c.state === "running" && c.currentTime > 0).length }',
					returnByValue: true,
				})
				return count.result.value
			} finally {
				await cdp.send('Runtime.releaseObjectGroup', { objectGroup })
			}
		}
		async function playing(expected: 'music' | 'sound' | false) {
			await expect
				.poll(
					() =>
						Promise.all([voices('HTMLAudioElement'), voices('AudioContext')]),
					{ timeout: 8000 },
				)
				.toEqual([Number(expected === 'music'), Number(expected === 'sound')])
			if (isolated)
				await expect
					.poll(
						() =>
							desktop.evaluate((win) => win.webContents.isCurrentlyAudible()),
						{ timeout: 8000 },
					)
					.toBe(Boolean(expected))
		}
		const button = (name: string) =>
			page.getByRole('button', { name, exact: true })
		const toggle = (name: string) =>
			page.getByRole('switch', { name, exact: true })
		const prefs = async () => {
			const config = await callCreator(page, 'config.get', {})
			if ('configError' in config) throw new Error(config.configError.reason)
			return config.playerDefaults
		}
		const { workId, projectDir } = await createV8Project(page, root)
		await button('雾港夜色').first().click()
		await page.getByTestId('open-studio').click()
		await publishV8Chapter(page, workId, { artwork: true })
		await button('作品设置').click()
		const path = join(root, '校准.wav')
		await writeFile(path, calibrationWave(isolated ? 6000 : 2))
		await button('导入配乐').click()
		await expect(page.getByRole('dialog', { name: '导入配乐' })).toContainText(
			'有权',
		)
		await pick([path], () => button('我有权使用，选择文件').click())
		await page.getByRole('textbox', { name: '曲名' }).fill('雨夜测试')
		await page.getByRole('textbox', { name: '情绪' }).fill('安静')
		await button('添加配乐').click()
		const title = page.getByText('雨夜测试', { exact: true })
		await title.hover()
		await button('编辑曲目').click()
		await page.getByRole('textbox', { name: '情绪' }).fill('安静、微凉')
		await button('保存曲目').click()
		await expect(page.getByText('安静、微凉', { exact: true })).toBeVisible()
		await shot('scene-music-library')
		const {
			music: [track],
		} = await callCreator(page, 'music.list', { workId })
		expect(track).toMatchObject({ title: '雨夜测试', mood: '安静、微凉' })
		await button('剧本').click()
		const script = page.getByTestId('script')
		await button('本场声音').first().click()
		const audio = page.getByRole('dialog', { name: '本场声音' })
		await audio.getByRole('combobox', { name: '环境声' }).selectOption('rain')
		await audio
			.getByRole('combobox', { name: '配乐' })
			.selectOption({ label: track.title })
		await expect(script.getByText('已暂存', { exact: true })).toBeVisible()
		await shot('scene-sound-editor')
		await button('本场声音').first().click()
		await button('预览编辑').click()
		const preview = page.getByTestId('draft-stage')
		await expect(preview).toContainText('细雨')
		await playing(false)
		await preview.getByRole('button', { name: '从这句播放' }).click()
		await playing('music')
		await preview.getByRole('button', { name: '停止播放' }).click()
		await playing(false)
		await button('全屏试玩').click()
		await expect(page.locator('.nl-player-stage')).toBeVisible()
		await playing('music')
		await button('静音').click()
		await playing(false)
		await expect.poll(prefs).toMatchObject({ muted: true })
		await button('返回剧本').click()
		await button('应用修改').click()
		await button('确认应用').click()
		await expect(button('应用修改')).toBeDisabled()
		const chapter = await callCreator(page, 'production.playerChapter', {
			workId,
			chapterId: 'ch0001',
		})
		expect(chapter.script).toContain('@sound rain')
		expect(chapter.script).toContain(`@music ${track.id}`)
		expect(Object.keys(chapter.music ?? {})).toEqual([track.id])
		await openPlay(page)
		await expect(button('取消静音')).toBeVisible()
		await playing(false)
		await button('取消静音').click()
		await playing('music')
		await shot('scene-sound-player')
		await button('设置').click()
		await playing(false)
		await expect(toggle('环境声')).not.toBeChecked()
		await expect(toggle('配乐')).toBeChecked()
		await toggle('配乐').click()
		await toggle('环境声').click()
		await expect.poll(prefs).toMatchObject({
			muted: false,
			ambienceEnabled: true,
			musicEnabled: false,
		})
		await shot('scene-sound-settings')
		await button('返回游戏').click()
		await playing('sound')
		await button('菜单').click()
		await playing(false)
		await button('返回游戏').click()
		await playing('sound')
		await button('返回作品页').click()
		await playing(false)
		await page.getByTestId('open-studio').click()
		await button('作品设置').click()
		await title.hover()
		await button('移除配乐').click()
		await page
			.getByRole('dialog', { name: /移除/ })
			.getByRole('button', { name: '确认', exact: true })
			.click()
		await expect(title).toHaveCount(0)
		expect((await callCreator(page, 'music.list', { workId })).music).toEqual(
			[],
		)
		const { volumeId } = await callCreator(page, 'workflow.get', { workId })
		const { book } = await installV8Work(
			page,
			projectDir,
			workId,
			volumeId,
			join(root, '雨夜.novelive'),
		)
		await page.getByRole('link', { name: '书库', exact: true }).click()
		await page.getByRole('tab', { name: '导入的作品', exact: true }).click()
		const card = page
			.getByTestId('library-book')
			.filter({ hasText: book.title })
		await card.getByText('简介与目录', { exact: true }).click()
		await card
			.getByRole('button', { name: '游玩', exact: true })
			.first()
			.click()
		await playing('sound')
		await button('设置').click()
		await expect(toggle('环境声')).toBeChecked()
		await expect(toggle('配乐')).not.toBeChecked()
		await toggle('环境声').click()
		await toggle('配乐').click()
		await button('返回游戏').click()
		await playing('music')
		await button('静音').click()
		await playing(false)
	})
})
