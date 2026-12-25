import { createHash } from 'node:crypto'
import { mkdir, readdir, readFile, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { expect, test } from '@playwright/test'
import { openPlay } from './support/player-paths'
import { publishV8Chapter } from './support/project'
import { onStudio } from './support/studio'

test('损坏的进度通过播放器显式备份重建后进入原章', async () => {
	test.skip(
		Boolean(process.env.NL_CHROMIUM || process.env.NL_STUDIO_WEB),
		'需要 Electron 本机存档',
	)
	await onStudio(
		test.info(),
		async (page, { workId, projectDir }, shot) => {
			await publishV8Chapter(page, workId, { artwork: true })
			const saves = join(
				dirname(dirname(projectDir)),
				'profile',
				'player-progress',
				createHash('sha256').update(workId).digest('hex'),
			)
			await mkdir(saves, { recursive: true })
			const file = join(saves, 'progress.json')
			const damaged = '{"saves": ['
			await writeFile(file, damaged)
			await openPlay(page)
			const repair = page.getByRole('button', { name: '备份并重建存档' })
			await expect(repair).toBeVisible()
			expect(await readFile(file, 'utf8')).toBe(damaged)
			await shot('continue-rebuild', repair)
			await repair.click()
			await expect(page.locator('.nl-player')).toHaveAttribute(
				'data-chapter-id',
				'ch0001',
			)
			const backup = (await readdir(saves)).find((name) =>
				name.startsWith('progress-corrupt-'),
			)
			if (!backup) throw Error('原存档缺少备份')
			expect(await readFile(join(saves, backup), 'utf8')).toBe(damaged)
			expect(
				await page.evaluate(
					(id) => window.novelive.host.progress?.load(id),
					workId,
				),
			).toMatchObject({ saves: [] })
		},
		undefined,
		{ libraryHost: true },
	)
})
