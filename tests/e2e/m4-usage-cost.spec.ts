// M4 usage connection identity: drives the built app headless with a
// throwaway profile, seeds real usage rows (provider and legacy connection
// identities on both sides of two days) into a real project.db, then
// verifies the usage page splits connections with equal model ids and
// filters by connection. Reference cost was removed from the usage page
// (40ad379f: cost cannot be measured reliably) — the page must render no
// cost column or dollar amounts at all. Screenshots land in the polish
// evidence directory when it exists. No network — NL_REPLAY strict
// without a cassette dir makes model calls impossible and none are issued.
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { _electron as electron, expect, test } from '@playwright/test'
import { Project } from '../../packages/creator/src/project'
import {
	defaultWorkSettings,
	formatVersion,
	projectFiles,
} from '../../packages/format/src/model'
import { skipOnboarding } from './support/profile'

const require = createRequire(
	new URL('../../apps/desktop/package.json', import.meta.url),
)
const workId = '00000000-0000-0000-0000-000000000001'
const volumeId = 'v1'
const evidenceDir =
	'/home/shizuku/Project/Novelive-omp-artifacts/polish-2026-12-04/evidence/task04'

test('M4 usage page splits connections by provider and renders no cost', async () => {
	const root = await mkdtemp(join(tmpdir(), 'novelive-usage-evidence-'))
	const directory = join(root, 'project')
	const profile = join(root, 'profile')
	try {
		using project = await Project.create(directory, {
			formatVersion,
			seriesId: 'usage',
			title: '用量验收',
			volumeIds: [volumeId],
		})
		await project.write(projectFiles.volume(volumeId), {
			formatVersion,
			volumeId,
			title: '第一卷',
			workIds: [workId],
		})
		await project.write(projectFiles.work(volumeId, workId), {
			formatVersion,
			workId,
			title: '用量验收',
			chapterIds: [],
			version: 1,
			minReaderVersion: 1,
			appVersion: '0.1.0',
			language: 'zh-CN',
			settings: defaultWorkSettings(),
		})
		project.tasks.registerWork({ workId, title: '用量验收' })
		await mkdir(join(profile, 'projects'), { recursive: true })
		await writeFile(join(profile, 'projects', workId), directory)
		skipOnboarding(profile)
		const now = Date.now()
		const day = 86_400_000
		const insert = project.database.prepare(
			`INSERT INTO usage(usage_id, work_id, at, slot, purpose, model, provider_name, connection,
				usage_input, usage_output, usage_cache_read, usage_cache_write, image_count, cost_usd, cost_priced)
			 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
		)
		const text = (
			id: string,
			at: number,
			purpose: string,
			model: string,
			provider: string | null,
			connection: string | null,
			input: number,
			output: number,
			cacheRead: number,
			costUsd: number,
			priced: number,
		) =>
			insert.run(
				id,
				workId,
				at,
				'writing',
				purpose,
				model,
				provider,
				connection,
				input,
				output,
				cacheRead,
				0,
				null,
				costUsd,
				priced,
			)
		// Provider-connection rows across two days — the seeded cost cents
		// exercise nothing visible: the page renders no cost column at all.
		text(
			'p1',
			now - day,
			'write',
			'deepseek-flash',
			'深度求索',
			'深度求索 / Flash',
			82_000,
			31_000,
			140_000,
			0.0618,
			1,
		)
		text(
			'p2',
			now - day + 3_600_000,
			'review',
			'deepseek-flash',
			'深度求索',
			'深度求索 / Flash',
			45_000,
			9_000,
			38_000,
			0.0243,
			1,
		)
		text(
			'p3',
			now - 3_600_000,
			'write',
			'deepseek-flash',
			'深度求索',
			'深度求索 / Flash',
			96_000,
			40_000,
			150_000,
			0.0768,
			1,
		)
		// Same model id through a second provider — must not merge in the table.
		text(
			'p4',
			now - 3_000_000,
			'write',
			'deepseek-flash',
			'中继站',
			'中继站 / Flash',
			12_000,
			4_000,
			0,
			0.0084,
			1,
		)
		// Rows on a legacy connection (no provider identity — the label
		// falls back to the raw connection string).
		text(
			'u1',
			now - 2_000_000,
			'preview',
			'devin-swe-2-1',
			null,
			'devin-swe-2-1 (relay.invalid)',
			210_000,
			18_000,
			90_000,
			0,
			0,
		)
		text(
			'u2',
			now - day,
			'synthesize',
			'devin-swe-2-1',
			null,
			'devin-swe-2-1 (relay.invalid)',
			130_000,
			22_000,
			60_000,
			0,
			0,
		)
		// Image rows: metered by count, no rate card — honestly unpriced.
		insert.run(
			'i1',
			workId,
			now - 1_000_000,
			'image',
			'draw',
			'offline-art-image',
			'火山方舟',
			'火山方舟 / seedream',
			null,
			null,
			null,
			null,
			7,
			0,
			0,
		)
		const app = await electron.launch({
			executablePath: require('electron'),
			args: ['apps/desktop', `--user-data-dir=${profile}`],
			env: {
				...process.env,
				ELECTRON_RENDERER_URL: '',
				NL_E2E: '1',
				NL_REPLAY: 'strict',
			},
		})
		try {
			const page = await app.firstWindow()
			await page.setViewportSize({ width: 914, height: 1600 })
			await expect(page.getByText('创作端已就绪')).toBeAttached()
			await page.getByRole('link', { name: '用量', exact: true }).click()
			const byModel = page.getByRole('region', { name: '按模型汇总' })
			// Provider connections render with their human labels and stay split.
			await expect(byModel).toContainText('深度求索 / Flash')
			await expect(byModel).toContainText('中继站 / Flash')
			await expect(byModel).toContainText('devin-swe-2-1 (relay.invalid)')
			await expect(byModel).toContainText('火山方舟 / seedream')
			// 参考金额已从用量页删除（40ad379f：成本无法可靠计量）——
			// 整页不出现美元符号或成本列，无论行是否有单价。
			await expect(byModel).not.toContainText('$')
			expect(await page.getByText('$').count()).toBe(0)
			if (process.env.NL_USAGE_EVIDENCE) {
				await mkdir(evidenceDir, { recursive: true })
				await page.screenshot({
					path: join(evidenceDir, 'usage-page-connections.png'),
					fullPage: true,
				})
			}
			// The model filter now lists connections, not bare model ids.
			const modelFilter = page.locator('select[aria-label="模型"]')
			await expect(
				modelFilter.locator('option', { hasText: '深度求索 / Flash' }),
			).toHaveCount(1)
			await expect(
				modelFilter.locator('option', { hasText: '中继站 / Flash' }),
			).toHaveCount(1)
			await modelFilter.selectOption({ label: '中继站 / Flash' })
			// Filtering by the second provider's connection isolates its rows:
			// the model table then shows only the 中继站 connection.
			await expect(byModel.getByRole('row', { name: /深度求索/ })).toHaveCount(
				0,
			)
			await expect(byModel).toContainText('中继站 / Flash')
			if (process.env.NL_USAGE_EVIDENCE)
				await page.screenshot({
					path: join(evidenceDir, 'usage-filtered-by-connection.png'),
					fullPage: true,
				})
		} finally {
			await app.close()
		}
	} finally {
		await rm(root, { recursive: true, force: true })
	}
})
