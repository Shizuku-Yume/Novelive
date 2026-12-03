import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { _electron as electron, expect, test } from '@playwright/test'
import sharp from 'sharp'
import { Project } from '../../packages/creator/src/project'
import { projectFiles } from '../../packages/format/src/model'
import {
	playerRef,
	playerScript,
	playerWorkId,
	seedPlayerProject,
} from '../fixtures/minimal-player'
import { skipOnboarding } from './support/profile'

const require = createRequire(
	new URL('../../apps/desktop/package.json', import.meta.url),
)

for (const missingAsset of [false, true]) {
	test(`M1b minimal player renders local compiled beats and advances all four text kinds${missingAsset ? ' and reports a missing referenced asset' : ''}`, async () => {
		const directory = await mkdtemp(join(tmpdir(), 'novelive-minimal-player-'))
		try {
			const root = join(directory, 'project')
			const png = (color: string) =>
				sharp({
					create: { width: 32, height: 128, channels: 3, background: color },
				})
					.png()
					.toBuffer()
			await seedPlayerProject(root, await png('#203060'), await png('#e06030'))
			if (missingAsset) {
				using project = await Project.open(root)
				await project.writeFile(
					projectFiles.scene(playerRef, 'aaaabbbb'),
					`${playerScript}@bg future/day\n: 不应出现。\n`,
				)
			}
			skipOnboarding(join(directory, 'profile'))
			const app = await electron.launch({
				executablePath: require('electron'),
				args: [
					'apps/desktop',
					'--enable-unsafe-swiftshader',
					'--use-gl=angle',
					'--use-angle=swiftshader',
					`--user-data-dir=${join(directory, 'profile')}`,
				],
				env: { ...process.env, ELECTRON_RENDERER_URL: '', NL_REPLAY: 'strict' },
			})
			try {
				const page = await app.firstWindow()
				await app.evaluate(({ BrowserWindow }) =>
					BrowserWindow.getAllWindows()[0].setContentSize(960, 540),
				)
				// setContentSize resolves before the compositor applies the new
				// size; wait until the viewport actually reaches it.
				await page.waitForFunction(
					() => innerWidth === 960 && innerHeight === 540,
				)
				await expect(page).toHaveURL(/^file:.*\/out\/renderer\/index\.html$/)
				await expect(
					page.getByRole('status').filter({ hasText: /^创作端已就绪$/ }),
				).toHaveText('创作端已就绪')
				await app.evaluate(({ dialog }, path) => {
					dialog.showOpenDialog = async () => ({
						canceled: false,
						filePaths: [path],
					})
				}, root)
				await page.evaluate((id) => {
					window.location.hash = `/work/${id}/play`
				}, playerWorkId)
				await page
					.getByRole('button', { name: /打开本地工程|重新定位工程文件夹/ })
					.click()
				const canvas = page.locator('.nl-player canvas')
				const text = page.locator('.nl-player-textbox')
				await expect(text).toHaveAttribute('data-kind', 'dialogue', {
					timeout: 20_000,
				})
				await expect(text.locator('.nl-player-name')).toHaveText('旅人')
				await expect(text.locator('.nl-text-display')).toHaveText(
					'你好，世界。',
				)
				await expect(page.locator('aside')).toHaveCount(0)
				if (missingAsset)
					// 缺失素材按占位降级继续播放（产品契约），原因以 toast 非致命呈现；
					// toast 会在几秒后自动消失，必须在加载完成时立刻断言。
					await expect(
						page.getByText('无法加载舞台素材，已用占位图继续。', {
							exact: false,
						}),
					).toBeVisible()
				async function at(x: number, y: number) {
					const pixels = await sharp(await canvas.screenshot())
						.raw()
						.toBuffer({ resolveWithObject: true })
					const offset =
						(Math.floor(pixels.info.height * y) * pixels.info.width +
							Math.floor(pixels.info.width * x)) *
						pixels.info.channels
					return Array.from(pixels.data.subarray(offset, offset + 3))
				}
				// The environment's compositor can shrink the window after
				// setContentSize; keep re-asserting the size until the viewport is
				// at the target and the stage pixels are visible.
				const settle = async () => {
					if (
						(await page.evaluate(
							() => innerWidth === 960 && innerHeight === 540,
						)) !== true
					) {
						await app.evaluate(({ BrowserWindow }) =>
							BrowserWindow.getAllWindows()[0].setContentSize(960, 540),
						)
						return false
					}
					return true
				}
				await expect
					.poll(async () => ((await settle()) ? at(0.02, 0.02) : null), {
						timeout: 20_000,
					})
					.toEqual([32, 48, 96])
				await expect
					.poll(async () => ((await settle()) ? at(0.5, 0.4) : null), {
						timeout: 20_000,
					})
					.toEqual([224, 96, 48])
				const evidence = 'test-results/evidence/m1b-production'
				await mkdir(evidence, { recursive: true })
				if (!missingAsset)
					await page.screenshot({ path: `${evidence}/05-minimal-player.png` })
				const advance = async () => {
					const viewport = page.locator('.nl-player-text')
					await expect(viewport).toHaveAttribute(
						'data-revealed',
						String(
							await viewport.locator('.nl-text-display [data-glyph]').count(),
						),
					)
					await canvas.click({ position: { x: 20, y: 20 } })
				}
				await advance()
				await expect(text).toHaveAttribute('data-kind', 'inner')
				await expect(text.locator('.nl-player-name')).toHaveText('听者')
				await expect(text.locator('.nl-text-display')).toHaveText(
					'我在想什么？',
				)
				await expect(text).toHaveCSS('font-style', 'italic')
				await advance()
				await expect(text).toHaveAttribute('data-kind', 'narration')
				await expect(text.locator('.nl-player-name')).toHaveCount(0)
				await expect(text.locator('.nl-text-display')).toHaveText(
					'风从窗边吹过。',
				)
				await advance()
				await expect(text).toHaveCount(0)
				await expect(
					page.locator(
						'.nl-player-caption[data-kind="caption"] .nl-text-display',
					),
				).toHaveText('黄昏时分')
				await advance()
				await expect(text.locator('.nl-text-display')).toHaveText('屋子静了。')
				await expect(text.locator('.nl-player-name')).toHaveText('来客')
				await expect.poll(() => at(0.5, 0.4)).toEqual([32, 48, 96])
				await expect.poll(() => at(0.25, 0.4)).toEqual([224, 96, 48])
				await advance()
				if (missingAsset) {
					// 缺素材的句子照常播出并走到章末：占位降级不阻断播放。
					await expect(text.locator('.nl-text-display')).toHaveText(
						'不应出现。',
					)
					await expect
						.poll(
							async () => {
								if (
									(await page.locator('.nl-player-overlay').textContent()) ===
									'本章结束'
								)
									return true
								// 推进可能被演出忙碌窗口吞掉（点击只补完动画），重试点击直到章末。
								await canvas.click({ position: { x: 20, y: 20 } })
								return false
							},
							{ timeout: 15_000 },
						)
						.toBe(true)
				} else {
					await expect(page.locator('.nl-player-overlay')).toHaveText(
						'本章结束',
					)
					await expect.poll(() => at(0.25, 0.4)).toEqual([32, 48, 96])
				}
			} finally {
				await app.close()
			}
		} finally {
			await rm(directory, { recursive: true, force: true })
		}
	})
}

test('M1b deep link to an unpublished chapter shows the distinct chapter message with published fallback', async () => {
	const directory = await mkdtemp(join(tmpdir(), 'novelive-deep-link-'))
	try {
		const root = join(directory, 'project')
		const png = (color: string) =>
			sharp({
				create: { width: 32, height: 128, channels: 3, background: color },
			})
				.png()
				.toBuffer()
		await seedPlayerProject(root, await png('#203060'), await png('#e06030'))
		{
			// 第二章存在但制作中：深链它必须说「本章尚未发布」（PLY-2），
			// 并提供播放已发布章节的入口，而不是笼统的「没有可玩章节」。
			using project = await Project.open(root)
			const file = projectFiles.work('v1', playerWorkId)
			await project.write(file, {
				...(await project.read(file)),
				chapterIds: ['ch1', 'ch2'],
			})
			await project.write(
				projectFiles.chapter({ ...playerRef, chapterId: 'ch2' }),
				{
					...(await project.read(projectFiles.chapter(playerRef))),
					chapterId: 'ch2',
					title: '第二章',
				},
			)
			await project.writeFile(
				projectFiles.scene({ ...playerRef, chapterId: 'ch2' }, 'aaaabbbb'),
				playerScript,
			)
			project.database
				.prepare(
					'INSERT INTO work (work_id, title, queue_pos, created_at) VALUES (?, ?, 0, 0)',
				)
				.run(playerWorkId, '测试')
			project.database
				.prepare(
					"INSERT INTO chapter (work_id, chapter_id, ord, user_state) VALUES (?, 'ch1', 1, 'published'), (?, 'ch2', 2, 'producing')",
				)
				.run(playerWorkId, playerWorkId)
		}
		skipOnboarding(join(directory, 'profile'))
		const app = await electron.launch({
			executablePath: require('electron'),
			args: [
				'apps/desktop',
				'--enable-unsafe-swiftshader',
				'--use-gl=angle',
				'--use-angle=swiftshader',
				`--user-data-dir=${join(directory, 'profile')}`,
			],
			env: { ...process.env, ELECTRON_RENDERER_URL: '', NL_REPLAY: 'strict' },
		})
		try {
			const page = await app.firstWindow()
			await expect(
				page.getByRole('status').filter({ hasText: /^创作端已就绪$/ }),
			).toHaveText('创作端已就绪')
			await app.evaluate(({ dialog }, path) => {
				dialog.showOpenDialog = async () => ({
					canceled: false,
					filePaths: [path],
				})
			}, root)
			await page.evaluate((id) => {
				window.location.hash = `/work/${id}/play?chapter=ch2`
			}, playerWorkId)
			await page
				.getByRole('button', { name: /打开本地工程|重新定位工程文件夹/ })
				.click()
			// 区分信息：「本章尚未发布」+ 解释 + 播放已发布章节入口（不是「没有可玩章节」）。
			await expect(page.getByText('本章尚未发布')).toBeVisible()
			await expect(
				page.getByText('这一章还没有制作完成，可以先玩已发布的章节。'),
			).toBeVisible()
			await expect(
				page.getByRole('button', { name: '播放已发布章节' }),
			).toBeVisible()
			// 点播放已发布章节：载入 ch1 的开头正常播放。
			await page.getByRole('button', { name: '播放已发布章节' }).click()
			await expect(
				page.locator('.nl-player-textbox .nl-text-display'),
			).toHaveText('你好，世界。', { timeout: 20_000 })
		} finally {
			await app.close()
		}
	} finally {
		await rm(directory, { recursive: true, force: true })
	}
})

test('M1b save slots can be renamed and deleted from the load screen', async () => {
	test.setTimeout(90_000)
	const directory = await mkdtemp(join(tmpdir(), 'novelive-save-delete-'))
	try {
		const root = join(directory, 'project')
		const png = (color: string) =>
			sharp({
				create: { width: 32, height: 128, channels: 3, background: color },
			})
				.png()
				.toBuffer()
		await seedPlayerProject(root, await png('#203060'), await png('#e06030'))
		skipOnboarding(join(directory, 'profile'))
		const app = await electron.launch({
			executablePath: require('electron'),
			args: [
				'apps/desktop',
				'--enable-unsafe-swiftshader',
				'--use-gl=angle',
				'--use-angle=swiftshader',
				`--user-data-dir=${join(directory, 'profile')}`,
			],
			env: { ...process.env, ELECTRON_RENDERER_URL: '', NL_REPLAY: 'strict' },
		})
		try {
			const page = await app.firstWindow()
			await app.evaluate(({ BrowserWindow }) =>
				BrowserWindow.getAllWindows()[0].setContentSize(960, 540),
			)
			await expect(
				page.getByRole('status').filter({ hasText: /^创作端已就绪$/ }),
			).toHaveText('创作端已就绪')
			await app.evaluate(({ dialog }, path) => {
				dialog.showOpenDialog = async () => ({
					canceled: false,
					filePaths: [path],
				})
			}, root)
			await page.evaluate((id) => {
				window.location.hash = `/work/${id}/play`
			}, playerWorkId)
			await page
				.getByRole('button', { name: /打开本地工程|重新定位工程文件夹/ })
				.click()
			const canvas = page.locator('.nl-player canvas')
			await expect(
				page.locator('.nl-player-textbox .nl-text-display'),
			).toHaveText('你好，世界。', { timeout: 20_000 })
			// 存档到 1 号槽：打开菜单 → 存档页 → 点空槽。
			await canvas.click({ position: { x: 20, y: 20 }, button: 'right' })
			await page.getByRole('button', { name: '存档', exact: true }).click()
			await page.getByRole('button', { name: '存入存档 1' }).click()
			// 读档页里 1 号槽已有存档；悬停出现重命名 / 删除操作（PLY-3）。
			await page.getByRole('button', { name: '读档', exact: true }).click()
			const slot = page.getByRole('button', { name: '读取存档 1' })
			await expect(slot).toBeVisible()
			await slot.hover()
			await page.getByRole('button', { name: '重命名存档' }).first().click()
			await page.getByRole('textbox', { name: '存档名称' }).fill('关键分歧点')
			await page.getByRole('textbox', { name: '存档名称' }).press('Enter')
			await expect(page.getByText('关键分歧点')).toBeVisible()
			// 删除要确认；确认后槽位回到空存档状态，不可恢复有明示。
			await slot.hover()
			await page.getByRole('button', { name: '删除存档' }).first().click()
			await expect(page.getByText('删除后无法恢复。')).toBeVisible()
			await page.getByRole('button', { name: '删除', exact: true }).click()
			await expect(page.getByText('关键分歧点')).toHaveCount(0)
			await expect(page.getByText('空存档位').first()).toBeVisible()
		} finally {
			await app.close()
		}
	} finally {
		await rm(directory, { recursive: true, force: true })
	}
})
