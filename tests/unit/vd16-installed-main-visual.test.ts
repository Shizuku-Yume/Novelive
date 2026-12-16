import { mkdir, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { afterEach, expect, test, vi } from 'vitest'
import { Project } from '../../packages/creator/src/project'
import { InstalledPackages } from '../../packages/creator/src/share/installed'
import { initializeExtractedProject } from '../../packages/creator/src/share/project'
import { tempdir } from '../fixtures/tempdir'
import { release as exportProject } from '../fixtures/work-packages/release'
import {
	workA,
	workB,
	workC,
	writeProject,
} from '../fixtures/work-packages/series'

const directories: string[] = []
afterEach(async () => {
	vi.restoreAllMocks()
	await Promise.all(
		directories
			.splice(0)
			.map((path) => rm(path, { recursive: true, force: true })),
	)
})

const noopWrites: Parameters<InstalledPackages['install']>[3] = async (
	_migrations,
	publish,
) => {
	await publish()
}
const trash = async () => {}

// 作品级作用域的主视觉路径：夹具没有 bible/style.json，生效画风条目
// 所有者层级回退到作品级（与 resolveWorkMainVisualPath 同一判定）。
const visualRelPath = `volumes/vol-a/works/${workA}/assets/style/main-visual.webp`

async function writeSeriesProject(root: string, visual?: Buffer) {
	const project = join(root, 'series-project')
	await writeProject(project)
	// 夹具的 project.db 是占位文本；导出/安装都要真实的工程数据库。
	await rm(join(project, 'project.db'), { force: true })
	initializeExtractedProject(project)
	// 清空章节场景：未发布的章节在更新安装时不触发剧本编译迁移
	// （本测试只断言列表投影，夹具场景文本不是可编译剧本）。
	const chapterFile = join(
		project,
		`volumes/vol-a/works/${workA}/chapters/ch-1/chapter.json`,
	)
	const chapter = JSON.parse(await readFile(chapterFile, 'utf8'))
	await writeFile(
		chapterFile,
		JSON.stringify({ ...chapter, sceneIds: [], published: false }),
	)
	if (visual) {
		const file = join(project, visualRelPath)
		await mkdir(join(file, '..'), { recursive: true })
		await writeFile(file, visual)
	}
	return project
}

async function openInstalled(root: string) {
	const dataDir = join(root, 'user-data')
	const documents = join(root, 'documents')
	return {
		dataDir,
		library: await InstalledPackages.open(dataDir, documents),
	}
}

test('installed package with a main visual exposes src and version in list()', async () => {
	const root = await tempdir('novelive-vd16-visual-')
	directories.push(root)
	const project = await writeSeriesProject(root, Buffer.from('main-visual-v1'))
	const destination = join(root, 'series.novelive')
	await exportProject({
		projectRoot: project,
		destination,
		scope: { level: 'series' },
	})
	const { dataDir, library } = await openInstalled(root)
	await library.install(
		destination,
		[],
		(await library.inspectPackage(destination)).packageId,
		noopWrites,
		trash,
	)

	const works = await library.list()
	const entry = works.find((work) => work.workId === workA)
	expect(entry?.mainVisual).toEqual({
		src: expect.stringMatching(/^production\/[a-f0-9]{64}\.webp$/),
		version: expect.any(Number),
	})
	// src 是 userData 缓存里的真实副本：界面经 resourceUrl 能取到图。
	const src = entry?.mainVisual?.src
	if (!src) throw new Error('Expected mainVisual on the installed work')
	expect((await stat(join(dataDir, 'cache', src))).isFile()).toBe(true)
	for (const siblingId of [workB, workC]) {
		const sibling = works.find((work) => work.workId === siblingId)
		expect(sibling).toBeDefined()
		expect(sibling?.mainVisual).toBeUndefined()
		expect(sibling).not.toHaveProperty('mainVisual')
	}
})

test('installed package without a main visual exposes no mainVisual field', async () => {
	const root = await tempdir('novelive-vd16-no-visual-')
	directories.push(root)
	const project = await writeSeriesProject(root)
	const destination = join(root, 'series.novelive')
	await exportProject({
		projectRoot: project,
		destination,
		scope: { level: 'series' },
	})
	const { library } = await openInstalled(root)
	await library.install(
		destination,
		[],
		(await library.inspectPackage(destination)).packageId,
		noopWrites,
		trash,
	)

	const works = await library.list()
	expect(works.length).toBeGreaterThan(0)
	for (const work of works) expect(work.mainVisual).toBeUndefined()
	expect(works.find((work) => work.workId === workA)).not.toHaveProperty(
		'mainVisual',
	)
})

test('a newer package version with a redrawn main visual yields a different version', async () => {
	const root = await tempdir('novelive-vd16-revisual-')
	directories.push(root)
	const project = await writeSeriesProject(root, Buffer.from('main-visual-v1'))
	const first = join(root, 'first.novelive')
	await exportProject({
		projectRoot: project,
		destination: first,
		scope: { level: 'series' },
	})
	const { library } = await openInstalled(root)
	await library.install(
		first,
		[],
		(await library.inspectPackage(first)).packageId,
		noopWrites,
		trash,
	)
	const before = (await library.list()).find((work) => work.workId === workA)
	if (!before?.mainVisual) throw new Error('Expected mainVisual before update')

	// 重画主视觉再导出一版：包版本递增，安装为已批准更新。
	await writeFile(join(project, visualRelPath), Buffer.from('main-visual-v2'))
	const second = join(root, 'second.novelive')
	await exportProject({
		projectRoot: project,
		destination: second,
		scope: { level: 'series' },
	})
	const { works: inspection, packageId } = await library.inspectPackage(second)
	const approved = inspection.flatMap((entry) =>
		entry.relation === 'update'
			? [
					{
						workId: entry.work.workId,
						installedVersion: entry.installedVersion,
						incomingVersion: entry.work.version,
					},
				]
			: [],
	)
	expect(approved.some((entry) => entry.workId === workA)).toBe(true)
	await library.install(second, approved, packageId, noopWrites, trash)
	const after = (await library.list()).find((work) => work.workId === workA)
	if (!after?.mainVisual) throw new Error('Expected mainVisual after update')
	expect(after.version).toBe(before.version + 1)
	expect(after.mainVisual.version).not.toBe(before.mainVisual.version)
	expect(after.mainVisual.src).not.toBe(before.mainVisual.src)
})

test('second list() call reuses memoized installation visual paths without reopening Project.open', async () => {
	const root = await tempdir('novelive-vd16-memo-')
	directories.push(root)
	const project = await writeSeriesProject(
		root,
		Buffer.from('main-visual-memo'),
	)
	const destination = join(root, 'series.novelive')
	await exportProject({
		projectRoot: project,
		destination,
		scope: { level: 'series' },
	})
	const { library } = await openInstalled(root)
	await library.install(
		destination,
		[],
		(await library.inspectPackage(destination)).packageId,
		noopWrites,
		trash,
	)

	const openSpy = vi.spyOn(Project, 'open')
	const first = (await library.list()).find((work) => work.workId === workA)
	expect(openSpy).toHaveBeenCalledTimes(1)
	const second = (await library.list()).find((work) => work.workId === workA)
	expect(openSpy).toHaveBeenCalledTimes(1)
	expect(second?.mainVisual).toEqual(first?.mainVisual)
})

test('old library.json index without mainVisual resolves visuals on open and skips missing installations', async () => {
	const root = await tempdir('novelive-vd16-old-index-')
	directories.push(root)
	const project = await writeSeriesProject(
		root,
		Buffer.from('main-visual-old-idx'),
	)
	const destination = join(root, 'series.novelive')
	await exportProject({
		projectRoot: project,
		destination,
		scope: { level: 'series' },
	})
	const { dataDir, library: initial } = await openInstalled(root)
	await initial.install(
		destination,
		[],
		(await initial.inspectPackage(destination)).packageId,
		noopWrites,
		trash,
	)

	const indexFile = join(dataDir, 'installed-works', 'library.json')
	const existingIndex = JSON.parse(await readFile(indexFile, 'utf8')) as Record<
		string,
		unknown
	>[]
	// 模拟旧索引：无 mainVisual 字段，并混入一条已缺失的安装目录。
	await writeFile(
		indexFile,
		JSON.stringify([
			...existingIndex,
			{
				workId: 'missing-work',
				version: 1,
				title: 'Missing',
				installation: 'nonexistent-installation',
				chapters: 1,
				published: 1,
			},
		]),
	)

	const reopened = await InstalledPackages.open(
		dataDir,
		join(root, 'documents'),
	)
	const works = await reopened.list()
	const entry = works.find((work) => work.workId === workA)
	expect(entry?.mainVisual).toEqual({
		src: expect.stringMatching(/^production\/[a-f0-9]{64}\.webp$/),
		version: expect.any(Number),
	})
	expect(works.find((work) => work.workId === workB)).not.toHaveProperty(
		'mainVisual',
	)
	expect(
		works.find((work) => work.workId === 'missing-work'),
	).not.toHaveProperty('mainVisual')
})
