import { dirname, join } from 'node:path'
import { expect, type Page } from '@playwright/test'
import { callCreator, installV8Work, publishV8Chapter } from './project'

type PlayerFixture = { workId: string; projectDir: string }

const button = (page: Page, name: string) =>
	page.getByRole('button', { name, exact: true })

/** 从剧本页进试玩：预览编辑 → 全屏。 */
export async function openPlaytest(page: Page) {
	await page
		.getByTestId('shell-sidebar')
		.getByRole('button', { name: '剧本', exact: true })
		.click()
	await button(page, '预览编辑').click()
	await button(page, '全屏试玩').click()
	await expect(page.locator('.nl-player-stage')).toBeVisible()
}

/** 从侧栏的作品页正式游玩。 */
export async function openPlay(page: Page) {
	await page
		.getByTestId('shell-current-work')
		.getByRole('link', { name: /作品页/ })
		.click()
	await page
		.getByTestId('work-page')
		.getByRole('button', { name: /^(开始|继续)游玩$/ })
		.click()
}

export async function publishProjectThroughGate(
	page: Page,
	fixture: PlayerFixture,
	shot: (name: string) => Promise<void>,
) {
	const { workId } = fixture
	return publishV8Chapter(page, workId, {
		artwork: true,
		onPlaytest: async () => {
			await openPlaytest(page)
			await expect(page.locator('.nl-player')).toHaveAttribute(
				'data-chapter-id',
				'ch0001',
			)
			await expect(button(page, '问制作组')).toBeVisible()
			await expect(button(page, '去剧本')).toBeVisible()
			await expect(page.locator('.nl-player-text')).toHaveAttribute(
				'data-text-finished',
				'true',
			)
			await page.keyboard.press('PageDown')
			await expect(
				page.locator('.nl-player-text .nl-text-display'),
			).toContainText('你终于来了')
			await expect(page.locator('.nl-player-text')).toHaveAttribute(
				'data-text-finished',
				'true',
			)
			await shot('review-play')
			await button(page, '确认本章').click()
			await expect(button(page, '确认本章')).toBeHidden()
			await expect
				.poll(async () => {
					const response = await callCreator(page, 'crew.items', {
						workId,
						status: 'open',
					})
					return response.items.some(
						(item) => item.decisionRef?.decisionKind === 'playtest',
					)
				})
				.toBe(false)
		},
	})
}

export async function openFollowingProjectChapter(
	page: Page,
	workId: string,
	shot: (name: string) => Promise<void>,
) {
	const next = (
		await callCreator(page, 'production.playerStatus', { workId })
	).chapters.find((chapter) => chapter.chapterId === 'ch0002')
	expect(next?.playable).toBe(true)
	if (!next) throw new Error('Missing real published second chapter')
	await button(page, '章节').click()
	await page.getByRole('button', { name: new RegExp(next.title) }).click()
	await expect(page.locator('.nl-player')).toHaveAttribute(
		'data-chapter-id',
		next.chapterId,
	)
	await expect(button(page, '确认本章')).toHaveCount(0)
	await shot('player-later-chapter')
}

// Starts in the project player, installs a real package, and finishes in the
// imported player. No routing injected, no fake installed book or playability.
export async function openInstalledSecondChapter(
	page: Page,
	fixture: PlayerFixture,
	shot: (name: string) => Promise<void>,
) {
	const { workId, projectDir } = fixture
	const { volumeId } = await callCreator(page, 'workflow.get', { workId })
	const { book, outline } = await installV8Work(
		page,
		projectDir,
		workId,
		volumeId,
		join(dirname(projectDir), 'player-40.novelive'),
	)
	const next = outline.chapters.find(
		(chapter) => chapter.chapterId === 'ch0002',
	)
	expect(next?.content).toBe('playable')
	if (!next) throw new Error('Missing installed second chapter')
	await button(page, '菜单').click()
	await button(page, '返回书库').click()
	await page.getByRole('tab', { name: '导入的作品', exact: true }).click()
	const card = page.getByTestId('library-book').filter({ hasText: book.title })
	await expect(card).toHaveCount(1)
	await card.getByText('简介与目录', { exact: true }).click()
	const chapter = card.getByText(next.title, { exact: true })
	await chapter
		.locator('../..')
		.getByRole('button', { name: '游玩', exact: true })
		.click()
	await expect(page.locator('.nl-player')).toHaveAttribute(
		'data-chapter-id',
		next.chapterId,
	)
	await expect(page.locator('.nl-player-stage')).toBeVisible()
	for (const action of ['问制作组', '去剧本', '确认本章'])
		await expect(button(page, action)).toHaveCount(0)
	await shot('player-installed')
}
