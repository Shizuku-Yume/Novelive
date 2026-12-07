import { mkdir, mkdtemp, rm, utimes, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
	type ElectronApplication,
	_electron as electron,
	expect,
	type Locator,
	type Page,
	test,
} from '@playwright/test'
import sharp from 'sharp'
import { applyDerivedAccent } from '../../packages/creator/src/editor/rules/settings'
import { deriveAccentFromImage } from '../../packages/creator/src/pipeline/art/accent'
import { Project } from '../../packages/creator/src/project'
import { registerCards } from '../../packages/creator/src/project/visual-workbench'
import {
	defaultWorkSettings,
	formatVersion,
	projectFiles,
} from '../../packages/format/src/model'
import { skipOnboarding } from './support/profile'

const require = createRequire(
	new URL('../../apps/desktop/package.json', import.meta.url),
)

const shotDir = process.env.NL_MAIN_VISUAL_SHOT_DIR
const workWithCoverId = '11111111-1111-4111-8111-111111111111'
const workWithoutCoverId = '22222222-2222-4222-8222-222222222222'
const volumeId = 'v0001'
const chapterId = 'ch0001'
const sceneId = 'aaaabbbb'

function blankConfigFile(theme: 'light' | 'dark', projectDir: string): string {
	const blank = {
		format: 'openai-completions' as const,
		compat: 'auto' as const,
		baseUrl: 'https://api.openai.com/v1',
		model: '',
		contextWindow: null,
		apiKey: '',
	}
	return JSON.stringify({
		theme,
		language: 'zh-CN',
		projectDir,
		models: {
			fast: { ...blank },
			main: { ...blank, inheritFast: true },
			writing: { ...blank, inheritFast: true },
			visual: { ...blank, inheritFast: true },
			image: {
				baseUrl: 'https://api.openai.com/v1',
				model: '',
				apiKey: '',
				concurrency: 8,
				retries: 3,
				quality: 'high',
				nativeMaxEdge: 1536,
				postProcess: 'single',
				upscaleTier: 'anime',
			},
		},
	})
}

async function renderIllustrationWebp(variant: 'twilight' | 'crimson') {
	const svg =
		variant === 'twilight'
			? `<svg xmlns="http://www.w3.org/2000/svg" width="1280" height="720" viewBox="0 0 1280 720">
  <defs>
    <linearGradient id="sky" x1="0" y1="0" x2="0" y2="1">
      <stop offset="0%" stop-color="#173b7a"/>
      <stop offset="60%" stop-color="#2c6eb5"/>
      <stop offset="100%" stop-color="#87b9e6"/>
    </linearGradient>
    <linearGradient id="sea" x1="0" y1="0" x2="1" y2="1">
      <stop offset="0%" stop-color="#1c4980"/>
      <stop offset="100%" stop-color="#0f2b52"/>
    </linearGradient>
  </defs>
  <rect width="1280" height="520" fill="url(#sky)"/>
  <circle cx="920" cy="210" r="88" fill="#f7e3a1"/>
  <path d="M0 440 Q320 340 660 430 T1280 400 L1280 540 L0 540 Z" fill="#1b3a6b"/>
  <rect y="500" width="1280" height="220" fill="url(#sea)"/>
  <path d="M410 500 L445 270 L480 500 Z" fill="#0d1d3a"/>
  <circle cx="445" cy="260" r="18" fill="#ffd972"/>
</svg>`
			: `<svg xmlns="http://www.w3.org/2000/svg" width="1280" height="720" viewBox="0 0 1280 720">
  <defs>
    <linearGradient id="dusk" x1="0" y1="0" x2="0" y2="1">
      <stop offset="0%" stop-color="#7c1d3d"/>
      <stop offset="55%" stop-color="#cf4e3c"/>
      <stop offset="100%" stop-color="#f2a65a"/>
    </linearGradient>
  </defs>
  <rect width="1280" height="720" fill="url(#dusk)"/>
  <circle cx="640" cy="310" r="120" fill="#ffe19c"/>
  <path d="M0 510 L260 410 L540 500 L860 390 L1280 490 L1280 720 L0 720 Z" fill="#3a1326"/>
</svg>`
	return sharp(Buffer.from(svg)).webp({ quality: 90 }).toBuffer()
}

async function seedLibraryWorks(root: string) {
	const projectsDir = join(root, 'projects')
	const registryDir = join(root, 'profile', 'projects')
	await mkdir(projectsDir, { recursive: true })
	await mkdir(registryDir, { recursive: true })

	const coverBytes = await renderIllustrationWebp('twilight')
	const coverProjectDir = join(projectsDir, 'cover-work')
	const coverProject = await Project.create(coverProjectDir, {
		formatVersion,
		seriesId: 'series-cover',
		title: '风铃记',
		volumeIds: [volumeId],
	})
	coverProject.tasks.registerWork({ workId: workWithCoverId, title: '风铃记' })
	await coverProject.write(projectFiles.volume(volumeId), {
		formatVersion,
		volumeId,
		title: '第一卷',
		workIds: [workWithCoverId],
	})
	await coverProject.write(projectFiles.work(volumeId, workWithCoverId), {
		formatVersion,
		workId: workWithCoverId,
		title: '风铃记',
		version: 0,
		appVersion: '0.1.0',
		minReaderVersion: 1,
		language: 'zh',
		chapterIds: [chapterId],
		settings: defaultWorkSettings(),
	})
	await coverProject.write(
		projectFiles.chapter({ volumeId, workId: workWithCoverId, chapterId }),
		{
			formatVersion,
			chapterId,
			title: '第一章 海风',
			published: true,
			sceneIds: [sceneId],
			paragraphIds: ['p0001'],
			cg: [],
		},
	)
	await coverProject.writeFile(
		projectFiles.chapterText(chapterId),
		'海风吹过灯塔。\n',
	)
	await coverProject.writeFile(
		projectFiles.scene(
			{ volumeId, workId: workWithCoverId, chapterId },
			sceneId,
		),
		'scene 灯塔\nsource p0001\n\n: 海风吹过灯塔。 #0001\n',
	)
	await coverProject.write(projectFiles.style({ level: 'series' }), {
		formatVersion,
		entries: [
			{
				id: 'style',
				status: 'confirmed',
				description: '清透海风赛璐璐',
			},
		],
	})
	coverProject.database
		.prepare(
			"INSERT INTO chapter (work_id, chapter_id, ord, user_state) VALUES (?, ?, 0, 'published')",
		)
		.run(workWithCoverId, chapterId)
	coverProject.database
		.prepare("UPDATE work SET status = 'done' WHERE work_id = ?")
		.run(workWithCoverId)
	registerCards(coverProject, workWithCoverId, [
		{ cardId: 'style', kind: 'style', firstChapter: false },
	])
	coverProject.database
		.prepare(
			"UPDATE visual_card SET status = 'final' WHERE work_id = ? AND card_id = 'style'",
		)
		.run(workWithCoverId)
	const mainVisualFile = join(coverProjectDir, 'assets/style/main-visual.webp')
	await mkdir(join(mainVisualFile, '..'), { recursive: true })
	await writeFile(mainVisualFile, coverBytes)
	await applyDerivedAccent(coverProject, volumeId, workWithCoverId, coverBytes)
	coverProject.close()

	const plainProjectDir = join(projectsDir, 'plain-work')
	const plainProject = await Project.create(plainProjectDir, {
		formatVersion,
		seriesId: 'series-plain',
		title: '星夜草稿',
		volumeIds: [volumeId],
	})
	plainProject.tasks.registerWork({
		workId: workWithoutCoverId,
		title: '星夜草稿',
	})
	await plainProject.write(projectFiles.volume(volumeId), {
		formatVersion,
		volumeId,
		title: '第一卷',
		workIds: [workWithoutCoverId],
	})
	await plainProject.write(projectFiles.work(volumeId, workWithoutCoverId), {
		formatVersion,
		workId: workWithoutCoverId,
		title: '星夜草稿',
		version: 0,
		appVersion: '0.1.0',
		minReaderVersion: 1,
		language: 'zh',
		chapterIds: [chapterId],
		settings: defaultWorkSettings(),
	})
	await plainProject.write(
		projectFiles.chapter({ volumeId, workId: workWithoutCoverId, chapterId }),
		{
			formatVersion,
			chapterId,
			title: '第一章',
			sceneIds: [],
			paragraphIds: ['p0001'],
			cg: [],
		},
	)
	await plainProject.writeFile(
		projectFiles.chapterText(chapterId),
		'星光落在屋檐上。\n',
	)
	plainProject.close()

	await writeFile(join(registryDir, workWithCoverId), coverProjectDir)
	await writeFile(join(registryDir, workWithoutCoverId), plainProjectDir)

	return {
		projectsDir,
		mainVisualFile,
		initialAccent: await deriveAccentFromImage(coverBytes),
	}
}

async function launchWithTheme(
	root: string,
	projectsDir: string,
	theme: 'dark' | 'light',
) {
	const profile = join(root, 'profile')
	const home = join(root, 'home')
	await mkdir(home, { recursive: true })
	skipOnboarding(profile)
	await writeFile(
		join(profile, 'config.json'),
		blankConfigFile(theme, projectsDir),
	)
	const app = await electron.launch({
		executablePath: require('electron'),
		args: ['apps/desktop', `--user-data-dir=${profile}`],
		env: {
			...process.env,
			ELECTRON_RENDERER_URL: '',
			HOME: home,
			NL_REPLAY: 'strict',
			NL_E2E: '1',
		},
	})
	const page = await app.firstWindow()
	await app.evaluate(({ BrowserWindow }) => {
		BrowserWindow.getAllWindows()[0].setContentSize(1440, 900)
	})
	await expect(page.getByText('创作端已就绪')).toBeAttached({ timeout: 30_000 })
	await page.waitForFunction(
		(expected) => document.documentElement.dataset.theme === expected,
		theme,
		{ timeout: 15_000 },
	)
	return { app, page }
}

async function assertNoNativeScrollbars(page: Page) {
	await page.evaluate(() => document.fonts.ready)
	const leaking = await page.evaluate(() =>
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
	)
	expect(leaking).toEqual([])
}

async function maybeShot(page: Page, name: string) {
	if (!shotDir) return
	await mkdir(shotDir, { recursive: true })
	await assertNoNativeScrollbars(page)
	await page.screenshot({
		path: join(shotDir, `${name}.png`),
		animations: 'disabled',
	})
}

async function expectCoverLoaded(img: Locator) {
	await expect(img).toBeVisible({ timeout: 15_000 })
	await expect
		.poll(
			() =>
				img.evaluate(
					(node) =>
						node instanceof HTMLImageElement &&
						node.complete &&
						node.naturalWidth > 0,
				),
			{ timeout: 15_000 },
		)
		.toBe(true)
}

test.describe('主视觉书库封面与作品默认主色', () => {
	test.setTimeout(180_000)

	test('library cover renders main visual vs GradientCover fallback, updates version on redraw, and work settings exposes derived accent & restore', async () => {
		const root = await mkdtemp(join(tmpdir(), 'novelive-main-visual-cover-'))
		let app: ElectronApplication | undefined
		try {
			const { projectsDir, mainVisualFile, initialAccent } =
				await seedLibraryWorks(root)
			const launched = await launchWithTheme(root, projectsDir, 'dark')
			app = launched.app
			const { page } = launched

			const coverCard = page.getByRole('link', { name: '风铃记' }).first()
			const plainCard = page.getByRole('link', { name: '星夜草稿' }).first()
			await expect(coverCard).toBeVisible({ timeout: 20_000 })
			await expect(plainCard).toBeVisible({ timeout: 20_000 })

			const coverImg = coverCard.getByTestId('library-cover-image')
			await expectCoverLoaded(coverImg)
			const srcBefore = await coverImg.getAttribute('src')
			expect(srcBefore).toMatch(
				/^novelive:\/\/cache\/production\/[0-9a-f]{64}\.webp\?v=\d+$/,
			)
			await expect(coverCard.locator('[data-palette]')).toHaveCount(0)

			await expect(plainCard.getByTestId('library-cover-image')).toHaveCount(0)
			await expect(plainCard.locator('[data-palette]')).toHaveCount(1)

			await maybeShot(page, 'library-dark')

			// 替换主视觉文件并推进修改时间，验证封面 URL 与版本号随之更新
			const redrawnBytes = await renderIllustrationWebp('crimson')
			await writeFile(mainVisualFile, redrawnBytes)
			const future = new Date(Date.now() + 5000)
			await utimes(mainVisualFile, future, future)

			await page.reload()
			await expect(page.getByText('创作端已就绪')).toBeAttached({
				timeout: 30_000,
			})
			const coverCardAfter = page.getByRole('link', { name: '风铃记' }).first()
			const coverImgAfter = coverCardAfter.getByTestId('library-cover-image')
			await expectCoverLoaded(coverImgAfter)
			const srcAfter = await coverImgAfter.getAttribute('src')
			expect(srcAfter).toMatch(
				/^novelive:\/\/cache\/production\/[0-9a-f]{64}\.webp\?v=\d+$/,
			)
			expect(srcAfter).not.toBe(srcBefore)
			const versionBefore = Number(srcBefore?.split('?v=')[1] ?? 0)
			const versionAfter = Number(srcAfter?.split('?v=')[1] ?? 0)
			expect(versionAfter).toBeGreaterThan(versionBefore)

			// 进入作品页打开作品设置抽屉：主色来自主视觉，支持手动改写与恢复
			await coverCardAfter.click()
			await page.getByRole('button', { name: '更多' }).click()
			await page.getByRole('menuitem', { name: '作品设置' }).click()

			const accentSource = page.getByTestId('accent-source')
			const restoreBtn = page.getByTestId('restore-derived-accent')
			const accentInput = page.getByRole('textbox', { name: '作品主色' })
			await expect(accentSource).toBeVisible({ timeout: 15_000 })
			await accentSource.scrollIntoViewIfNeeded()
			await expect(accentSource).toHaveAttribute(
				'data-accent-source',
				'main-visual',
			)
			await expect(accentSource).toContainText('来自主视觉')
			await expect(accentInput).toHaveValue(initialAccent)
			await expect(restoreBtn).toBeDisabled()

			await maybeShot(page, 'work-settings-accent')

			await accentInput.fill('#c44536')
			await accentInput.press('Enter')
			await expect(accentSource).toHaveAttribute(
				'data-accent-source',
				'manual',
				{ timeout: 10_000 },
			)
			await expect(accentSource).toContainText('手动设置')
			await expect(restoreBtn).toBeEnabled()

			await restoreBtn.click()
			await expect(accentSource).toHaveAttribute(
				'data-accent-source',
				'main-visual',
				{ timeout: 10_000 },
			)
			await expect(accentInput).toHaveValue(
				await deriveAccentFromImage(redrawnBytes),
			)
			await expect(restoreBtn).toBeDisabled()
		} finally {
			if (app) await app.close()
			await rm(root, { recursive: true, force: true })
		}
	})

	test('library light theme displays main visual cover alongside GradientCover fallback', async () => {
		const root = await mkdtemp(join(tmpdir(), 'novelive-main-visual-light-'))
		let app: ElectronApplication | undefined
		try {
			const { projectsDir } = await seedLibraryWorks(root)
			const launched = await launchWithTheme(root, projectsDir, 'light')
			app = launched.app
			const { page } = launched

			const coverCard = page.getByRole('link', { name: '风铃记' }).first()
			const plainCard = page.getByRole('link', { name: '星夜草稿' }).first()
			await expect(coverCard).toBeVisible({ timeout: 20_000 })
			await expect(plainCard).toBeVisible({ timeout: 20_000 })

			await expectCoverLoaded(coverCard.getByTestId('library-cover-image'))
			await expect(plainCard.locator('[data-palette]')).toHaveCount(1)

			await maybeShot(page, 'library-light')
		} finally {
			if (app) await app.close()
			await rm(root, { recursive: true, force: true })
		}
	})
})
