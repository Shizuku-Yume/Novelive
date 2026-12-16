import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, test } from '@playwright/test'
import { createV8Project } from './support/project'
import { launchV8Electron } from './support/shoot'

test('真实 Desktop：冻结全系列、查验、安装目录版并只批准第一部更新', async () => {
	const root = await mkdtemp(join(tmpdir(), 'v8-host-share-'))
	try {
		const { app, page } = await launchV8Electron(
			join(root, 'profile'),
			join(root, 'home'),
		)
		try {
			const { projectDir, workId, secondWorkId } = await createV8Project(
				page,
				root,
			)
			const result = await page.evaluate(
				async ({ projectRoot, workId, secondWorkId, paths }) => {
					const { share, installed } = window.novelive.host
					if (!share || !installed) throw new Error('缺少真实 Desktop 作品包桥')
					const stages: string[] = []
					const stop = share.onProgress?.((progress) =>
						stages.push(progress.stage),
					)
					try {
						const release = async (packagePath: string, index: number) => {
							const preview = await share.call({
								operation: 'previewExport',
								projectRoot,
								scope: { level: 'series' },
								includeSource: true,
							})
							if (!preview.ok) throw new Error(preview.error.message)
							const write = await share.call({
								operation: 'export',
								manifestId: preview.result.manifestId,
								destination: packagePath,
								operationId: `export-${index}`,
							})
							if (!write.ok) throw new Error(write.error.message)
							const check = await share.call({
								operation: 'inspectImport',
								packagePath,
							})
							if (!check.ok) throw new Error(check.error.message)
							const approvedUpdates = check.result.works.flatMap((entry) =>
								entry.relation === 'update' && entry.work.workId === workId
									? [
											{
												workId,
												installedVersion: entry.installedVersion,
												incomingVersion: entry.work.version,
											},
										]
									: [],
							)
							const install = await share.call({
								operation: 'import',
								packagePath,
								packageId: check.result.packageId,
								operationId: `install-${index}`,
								approvedUpdates,
							})
							if (!install.ok) throw new Error(install.error.message)
							return {
								preview: preview.result,
								works: write.result.works,
								inspection: check.result,
								installation: install.result,
							}
						}
						const first = await release(paths[0], 1)
						const next = await release(paths[1], 2)
						const list = await installed.list()
						const outline = await installed.outline(secondWorkId, 1)
						return { first, next, list, outline, stages }
					} finally {
						stop?.()
					}
				},
				{
					projectRoot: projectDir,
					workId,
					secondWorkId,
					paths: [join(root, 'first.novelive'), join(root, 'next.novelive')],
				},
			)
			const { first, next, list, outline, stages } = result
			expect(
				first.preview.volumes.flatMap((v) => v.works.map((w) => w.workId)),
			).toEqual([workId, secondWorkId])
			expect(first.works).toEqual([
				{ workId, version: 1 },
				{ workId: secondWorkId, version: 1 },
			])
			expect(first.installation.installed).toEqual(first.works)
			expect(next.inspection.packageId).not.toBe(first.inspection.packageId)
			expect(next.inspection.works.map((e) => e.relation)).toEqual([
				'update',
				'update',
			])
			expect(next.installation.installed).toEqual([{ workId, version: 2 }])
			expect(next.installation.skipped).toEqual([
				{ workId: secondWorkId, reason: 'not_approved' },
			])
			expect(list).toEqual(
				expect.arrayContaining([
					expect.objectContaining({ workId, version: 2 }),
					expect.objectContaining({
						workId: secondWorkId,
						version: 1,
						playableCount: 0,
					}),
				]),
			)
			expect(outline).toEqual(
				first.preview.volumes
					.flatMap((v) => v.works)
					.find((w) => w.workId === secondWorkId),
			)
			expect(outline.chapterCount).toBeGreaterThan(0)
			expect(
				outline.chapters.every((c) => c.content === 'directory_only'),
			).toBe(true)
			expect(stages).toEqual(
				expect.arrayContaining(['writing', 'copying', 'extracting']),
			)
		} finally {
			await app.close()
		}
	} finally {
		await rm(root, { recursive: true, force: true })
	}
})
