import { mkdtemp, readdir, rm, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, test } from 'vitest'
import { InstalledPackages } from '../../packages/creator/src/share/installed'
import { initializeExtractedProject } from '../../packages/creator/src/share/project'
import { release as exportPackage } from '../fixtures/work-packages/release'
import { writeProject } from '../fixtures/work-packages/series'

const directories: string[] = []
afterEach(async () => {
	await Promise.all(
		directories
			.splice(0)
			.map((path) => rm(path, { recursive: true, force: true })),
	)
})

async function makeTempdir() {
	const directory = await mkdtemp(join(tmpdir(), 'novelive-uninstall-'))
	directories.push(directory)
	return directory
}

const noopWrites = async (
	_migrations: unknown,
	publish: () => Promise<void>,
) => {
	await publish()
}

/**
 * 真实的多作品系列包：work-packages/series 夹具的 vol-a 同一卷里装着
 * workA/workB 两部作品，series 级导出把它们装进同一个 .novelive——
 * 共享一个安装目录与一份归档，正是卸载语义最绕的那种形状。
 */
async function writeSeriesArchive(root: string) {
	const project = join(root, 'series-project')
	await writeProject(project)
	// 夹具的 project.db 是占位文本；导出的发布判定要 Project.open 读
	// 真实数据库（与导入后初始化同一路径）。
	await rm(join(project, 'project.db'), { force: true })
	initializeExtractedProject(project)
	const destination = join(root, 'series.novelive')
	const works = await exportPackage({
		projectRoot: project,
		destination,
		scope: { level: 'series' },
	})
	return { destination, works }
}

async function openInstalled(root: string) {
	const dataDir = join(root, 'user-data')
	const documents = join(root, 'documents')
	return {
		dataDir,
		documents,
		library: await InstalledPackages.open(dataDir, documents),
	}
}

test('uninstall of a shared multi-work package keeps the install dir until the last work', async () => {
	const root = await makeTempdir()
	const { destination, works } = await writeSeriesArchive(root)
	expect(works.length).toBeGreaterThanOrEqual(2)
	const { dataDir, documents, library } = await openInstalled(root)
	const trashed: string[] = []
	const trash = async (path: string) => {
		trashed.push(path)
	}
	const { installed } = await library.install(
		destination,
		[],
		(await library.inspectPackage(destination)).packageId,
		noopWrites as never,
		trash,
	)
	expect(installed.length).toBeGreaterThanOrEqual(2)
	const [first, ...rest] = installed
	const last = rest[rest.length - 1]
	// 同一系列包的多部作品共享同一个安装目录与归档。
	const installationRoot = join(dataDir, 'installed-works')
	const [installationId] = (await readdir(installationRoot)).filter(
		(name) => name !== 'library.json',
	)
	const archivePath = join(
		documents,
		'Novelive',
		'导入的作品',
		`${installationId}.novelive`,
	)
	expect((await stat(archivePath)).isFile()).toBe(true)

	// 第一部卸载：安装目录与归档都必须原样保留——其余作品还要玩。
	const firstOut = await library.uninstall(first.workId, first.version, trash)
	expect(firstOut).toEqual({
		uninstalled: true,
		archived: false,
		keptForSeries: true,
	})
	expect(
		(await stat(join(installationRoot, installationId))).isDirectory(),
	).toBe(true)
	expect((await stat(archivePath)).isFile()).toBe(true)
	expect(trashed).toEqual([])
	// 索引里只剩其余作品（卸载先写新索引再碰磁盘，绝不反过来）。
	expect((await library.list()).map((work) => work.workId)).not.toContain(
		first.workId,
	)
	expect((await library.list()).map((work) => work.workId)).toContain(
		last.workId,
	)

	// 中间每一部（共享安装尚未清空）同样不动磁盘。
	for (const work of rest.slice(0, -1)) {
		const out = await library.uninstall(work.workId, work.version, trash)
		expect(out).toEqual({
			uninstalled: true,
			archived: false,
			keptForSeries: true,
		})
		expect(
			(await stat(join(installationRoot, installationId))).isDirectory(),
		).toBe(true)
	}
	expect(trashed).toEqual([])

	// 最后一部卸载：安装目录删除、归档进（假）回收站。
	const lastOut = await library.uninstall(last.workId, last.version, trash)
	expect(lastOut).toEqual({ uninstalled: true, archived: true })
	expect(trashed).toEqual([archivePath])
	expect(
		(await readdir(installationRoot)).filter((name) => name !== 'library.json'),
	).toEqual([])
	expect(await library.list()).toEqual([])
})

test('uninstall keeps the archive in place when the system trash fails', async () => {
	const root = await makeTempdir()
	const { destination } = await writeSeriesArchive(root)
	const { documents, library } = await openInstalled(root)
	// 逐部卸载到只剩最后一部，再验证回收站失败时的归档留存。
	const failingTrash = async (path: string) => {
		throw new Error(`no trash for ${path}`)
	}
	const { installed } = await library.install(
		destination,
		[],
		(await library.inspectPackage(destination)).packageId,
		noopWrites as never,
		async () => {},
	)
	for (const work of installed.slice(0, -1))
		await library.uninstall(work.workId, work.version, async () => {})
	const last = installed[installed.length - 1]
	const out = await library.uninstall(last.workId, last.version, failingTrash)
	// 合同语义：回收站不可用（tmpfs、网络盘）时归档原地保留，
	// archived: false 让 UI 说清——绝不为了卸载干净而永久删除。
	expect(out).toEqual({ uninstalled: true, archived: false })
	const archiveDir = join(documents, 'Novelive', '导入的作品')
	const remaining = await readdir(archiveDir)
	expect(remaining.filter((name) => name.endsWith('.novelive')).length).toBe(1)
	expect(await library.list()).toEqual([])
})
