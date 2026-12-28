import { createWriteStream } from 'node:fs'
import {
	mkdir,
	readdir,
	readFile,
	rm,
	symlink,
	writeFile,
} from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { text } from 'node:stream/consumers'
import { pipeline } from 'node:stream/promises'
import { projectFiles } from '@novelive/format/model'
import { packageMimetype, packageReaderVersion } from '@novelive/format/package'
import { openPackage } from '@novelive/format/package/codec'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { type Entry, openPromise } from 'yauzl'
import { ZipFile } from 'yazl'
import { DomainProject } from '../../packages/creator/src/domain'
import { publishChapter } from '../../packages/creator/src/domain/publication'
import { Project } from '../../packages/creator/src/project'
import {
	loadPlayerChapter,
	loadPlayerStatus,
} from '../../packages/creator/src/project/player'
import { InstalledPackages } from '../../packages/creator/src/share/installed'
import {
	importProject,
	initializeExtractedProject,
} from '../../packages/creator/src/share/project'
import { migratePackageJson } from '../../packages/format/src/package/migrations'
import { tempdir } from '../fixtures/tempdir'
import { exportPackage } from '../fixtures/work-packages/codec'
import { release as exportProject } from '../fixtures/work-packages/release'
import {
	artPath,
	chapterPath,
	projectEntries,
	scenePath,
	scope,
	series,
	work,
	workA,
	workB,
	workC,
	workPath,
	writeProject,
} from '../fixtures/work-packages/series'

let directory: string
let projectRoot: string
let destination: string

beforeEach(async () => {
	directory = await tempdir('novelive-archive-test-')
	projectRoot = join(directory, 'project')
	destination = join(directory, 'book.novelive')
	await writeProject(projectRoot)
})
afterEach(() => rm(directory, { recursive: true, force: true }))

type RawEntry = [path: string, value: string, compress?: boolean, mode?: number]
const marker: RawEntry = [packageMimetype.path, packageMimetype.content, false]

function releasedEntries(): Map<string, string> {
	const entries = projectEntries()
	for (const path of entries.keys()) {
		if (path.endsWith('/work.json')) {
			const manifest = JSON.parse(entries.get(path) as string)
			entries.set(path, JSON.stringify({ ...manifest, version: 1 }))
		} else if (
			path.startsWith('source/') ||
			path.startsWith('candidates/') ||
			path === 'project.db'
		) {
			entries.delete(path)
		}
	}
	return entries
}

async function rawArchive(entries: RawEntry[]) {
	const zip = new ZipFile()
	for (const [path, value, compress = !path.endsWith('.webp'), mode] of entries)
		zip.addBuffer(Buffer.from(value), path, { compress, mode })
	const complete = pipeline(zip.outputStream, createWriteStream(destination))
	zip.end()
	await complete
}

async function invalidNameArchive(name: string) {
	// Start with a same-length placeholder so the ZIP itself stays well-formed.
	const placeholder = 'x'.repeat(name.length)
	await rawArchive([marker, ...releasedEntries(), [placeholder, 'contents']])
	const zip = await readFile(destination)
	for (let offset = zip.indexOf(placeholder); offset >= 0; ) {
		zip.write(name, offset, 'ascii')
		offset = zip.indexOf(placeholder, offset + name.length)
	}
	await writeFile(destination, zip)
}

describe('M5 .novelive archive', () => {
	it('keeps a chapter with staged scenes unpublished in both kinds of import', async () => {
		await rm(join(projectRoot, 'project.db'))
		initializeExtractedProject(projectRoot)
		using project = await Project.open(projectRoot)
		project.registerWork({
			workId: workA,
			title: work.title,
			volumeId: scope.volumeId,
		})
		project.database
			.prepare(
				"INSERT INTO chapter (work_id, chapter_id, volume_id, title, seq, status, published, revision, created_at, updated_at) VALUES (?, ?, ?, 'Ch1', 1, 'writing', 0, 1, 0, 0)",
			)
			.run(workA, work.chapterIds[0], scope.volumeId)
		await exportProject({ projectRoot, destination, scope })
		const installed = await InstalledPackages.open(directory, directory)
		await installed.install(
			destination,
			[],
			(await installed.inspectPackage(destination)).packageId,
			async (_, publish) => publish(),
			async () => {},
		)
		expect(await installed.list()).toMatchObject([
			{ chapters: 1, published: 0 },
		])
		// 章节存在但未发布：player 现在区分 unpublished 与 not_found，
		// 让读者端能分辨「还没出版」与「根本没有这一章」。
		await expect(
			installed.chapter(workA, 1, work.chapterIds[0]),
		).rejects.toMatchObject({
			code: 'unpublished',
		})
		using archive = await openPackage(destination)
		const fork = await importProject(archive, directory, directory)
		expect(
			await loadPlayerStatus(fork.projectRoot, fork.workIds[0]),
		).toMatchObject({
			chapters: [{ published: false }],
		})
	})

	it.each([
		[': @shadow {{form letter}雨天。{{/form}', 1, 1],
		['@shadow guest off\n: 雨天。', 1, 2],
		[': {form letter}雨天。{/form}', 1, 2],
		[': 雨天。', 2, 2],
	] as const)(
		'opens the first published chapter in a fork: %s',
		async (body, minimum, expected) => {
			await rm(join(projectRoot, 'project.db'))
			initializeExtractedProject(projectRoot)
			using project = await Project.open(projectRoot)
			const ref = { ...scope, chapterId: work.chapterIds[0] }
			const first = await project.read(projectFiles.chapter(ref))
			const second = { ...ref, chapterId: 'ch-2' }
			const file = projectFiles.work(ref.volumeId, ref.workId)
			await project.write(file, {
				...(await project.read(file)),
				minReaderVersion: minimum,
				chapterIds: [ref.chapterId, second.chapterId],
			})
			await project.write(projectFiles.chapter(second), {
				...first,
				chapterId: second.chapterId,
			})
			project.registerWork({
				workId: workA,
				title: work.title,
				volumeId: scope.volumeId,
			})
			project.database
				.prepare(
					"INSERT INTO chapter (work_id, chapter_id, volume_id, title, seq, status, published, revision, created_at, updated_at) VALUES (?, ?, ?, 'Ch1', 1, 'writing', 0, 1, 0, 0), (?, ?, ?, 'Ch2', 2, 'writing', 0, 1, 0, 0)",
				)
				.run(
					workA,
					ref.chapterId,
					scope.volumeId,
					workA,
					second.chapterId,
					scope.volumeId,
				)
			for (const sceneId of first.sceneIds)
				await project.writeFile(
					projectFiles.scene(second, sceneId),
					Buffer.from(`scene 雨\nsource p0001-p0001\n\n${body} #cafe\n`),
				)
			using domain = await DomainProject.open(projectRoot)
			expect((await publishChapter(domain, second, 'production')).changed).toBe(
				true,
			)
			await exportProject({ projectRoot, destination, scope })
			using archive = await openPackage(destination)
			expect(archive.works[0].work).toMatchObject({
				formatVersion: 1,
				minReaderVersion: expected,
			})
			const { projectRoot: fork, workIds } = await importProject(
				archive,
				directory,
				directory,
			)
			using copy = await Project.open(fork)
			const mapped = (
				await copy.read(projectFiles.work(ref.volumeId, workIds[0]))
			).chapterIds
			expect(mapped[1]).not.toBe(second.chapterId)
			expect(
				await copy.read(
					projectFiles.chapter({
						...second,
						workId: workIds[0],
						chapterId: mapped[1],
					}),
				),
			).toMatchObject({ sourceChapterId: second.chapterId })
			const cache = join(directory, 'cache')
			await expect(
				loadPlayerChapter(fork, workIds[0], cache),
			).resolves.toMatchObject({
				chapter: { chapterId: mapped[1] },
			})
			await expect(
				loadPlayerChapter(fork, workIds[0], cache, mapped[0]),
			).rejects.toMatchObject({ code: 'unpublished' })
		},
	)

	it('writes the host version only after a successful export', async () => {
		await rm(join(projectRoot, 'project.db'))
		initializeExtractedProject(projectRoot)
		const version = async () =>
			JSON.parse(await readFile(join(projectRoot, workPath), 'utf8')).version
		await mkdir(destination)
		await expect(
			exportProject({ projectRoot, destination, scope }),
		).rejects.toThrow()
		expect(await version()).toBe(0)
		await rm(destination, { recursive: true })
		for (const release of [1, 2]) {
			expect(await exportProject({ projectRoot, destination, scope })).toEqual([
				{ workId: workA, version: release },
			])
			expect(await version()).toBe(release)
			using archive = await openPackage(destination)
			expect(archive.works[0].work).toMatchObject({
				formatVersion: 1,
				version: release,
			})
		}
	})

	it('uses the physical ZIP marker, UTF-8 filenames and locked compression', async () => {
		await exportPackage({ projectRoot, destination, scope })
		const zip = await openPromise(destination, { lazyEntries: true })
		const entries: Entry[] = []
		for await (const entry of zip.eachEntry()) entries.push(entry)
		expect(entries[0]).toMatchObject({
			fileName: 'mimetype',
			compressionMethod: 0,
			relativeOffsetOfLocalHeader: 0,
		})
		expect(entries.find((entry) => entry.fileName === artPath)).toMatchObject({
			compressionMethod: 0,
			generalPurposeBitFlag: expect.any(Number),
		})
		expect(
			entries.find((entry) => entry.fileName === artPath)
				?.generalPurposeBitFlag,
		).toSatisfy((flags: number) => (flags & 0x800) !== 0)
		for (const path of ['series.json', 'styles.css', scenePath])
			expect(
				entries.find((entry) => entry.fileName === path)?.compressionMethod,
			).toBe(8)
	})

	it.each([
		[scope, ['vol-a'], [workA]],
		[
			{ level: 'volume', volumeId: 'vol-a' } as const,
			['vol-a'],
			[workA, workB],
		],
		[{ level: 'series' } as const, ['vol-a', 'vol-b'], [workA, workB, workC]],
	] as const)(
		'round-trips %j with inherited content and excludes private files',
		async (selection, volumes, ids) => {
			const works = await exportPackage({
				projectRoot,
				destination,
				scope: selection,
			})
			using archive = await openPackage(destination)
			expect(archive.series.volumeIds).toEqual(volumes)
			expect(archive.works).toEqual(works)
			expect(works.map(({ work }) => work.workId)).toEqual(ids)
			expect(works[0].work).toMatchObject({
				version: 1,
				futureField: { preserved: true },
			})
			if (ids.some((id) => id === workB)) expect(works[1].work.version).toBe(5)
			expect(
				JSON.parse(await readFile(join(projectRoot, workPath), 'utf8')).version,
			).toBe(0)
			expect(
				Array.from(archive.entries()).some((path) =>
					/^source\/|^candidates\/|^project\.db$/.test(path),
				),
			).toBe(false)
			const extracted = join(directory, 'extracted')
			await archive.extractTo(extracted)
			expect(await readdir(extracted)).not.toContain('mimetype')
			for (const path of [
				artPath,
				scenePath,
				'styles.css',
				'volumes/vol-a/styles.css',
				projectFiles.styles(scope),
			])
				expect(await readFile(join(extracted, path))).toEqual(
					await readFile(join(projectRoot, path)),
				)
			expect(
				JSON.parse(await readFile(join(extracted, 'glossary.json'), 'utf8')),
			).toMatchObject({ future: 'keep' })
			expect(await text(await archive.openEntry('mimetype'))).toBe(
				packageMimetype.content,
			)
		},
	)

	it('includes allowed source files only when explicitly selected', async () => {
		await exportPackage({
			projectRoot,
			destination,
			scope,
			includeSource: true,
		})
		using archive = await openPackage(destination)
		expect(
			Array.from(archive.entries()).filter((path) =>
				path.startsWith('source/'),
			),
		).toEqual(['source/original.txt'])
		expect(await text(await archive.openEntry('source/original.txt'))).toBe(
			'Original text, opt-in only',
		)
	})

	it('allows resource folders with file extensions in their names', async () => {
		const art: RawEntry = ['assets/album.webp/cover.webp', 'cover']
		const lore: RawEntry = [
			'bible/notes.json/detail.json',
			JSON.stringify({ formatVersion: 1 }),
		]
		for (const [path, contents] of [art, lore]) {
			const absolute = join(projectRoot, path)
			await mkdir(dirname(absolute), { recursive: true })
			await writeFile(absolute, contents)
		}
		await exportPackage({ projectRoot, destination, scope })
		using archive = await openPackage(destination)
		const extracted = join(directory, 'extracted')
		await archive.extractTo(extracted)
		for (const [path, contents] of [art, lore])
			expect(await readFile(join(extracted, path), 'utf8')).toBe(contents)
	})

	it('does not overwrite an existing destination after an export error', async () => {
		await writeFile(destination, 'previous export')
		await rm(join(projectRoot, scenePath))
		await expect(
			exportPackage({ projectRoot, destination, scope }),
		).rejects.toMatchObject({ code: 'write_failed' })
		expect(await readFile(destination, 'utf8')).toBe('previous export')
		expect(await readdir(directory)).toEqual(['book.novelive', 'project'])
	})

	it.skipIf(process.platform === 'win32')(
		'does not follow project symlinks when exporting',
		async () => {
			const original = join(projectRoot, 'source/original.txt')
			await rm(original)
			await symlink(join(projectRoot, 'project.db'), original)
			await exportPackage({
				projectRoot,
				destination,
				scope,
				includeSource: true,
			})
			using archive = await openPackage(destination)
			expect(Array.from(archive.entries())).not.toContain('source/original.txt')
		},
	)

	it.each<{ entries: RawEntry[]; message: string }>([
		{
			entries: [[marker[0], 'not Novelive', false]],
			message: 'media type marker',
		},
		{ entries: [['styles.css', 'css'], marker], message: 'media type marker' },
		{
			entries: [[marker[0], marker[1], true]],
			message: 'compression or encryption',
		},
		{
			entries: [marker, ['series.json', '{}']],
			message: 'conflicting entry name',
		},
		{
			entries: [marker, ['project.db', 'private']],
			message: 'unsafe entry name',
		},
		{
			entries: [marker, ['assets/NUL.webp', 'device']],
			message: 'not portable',
		},
		{
			entries: [
				marker,
				['assets/tile.webp', 'one'],
				['assets/TILE.webp', 'two'],
			],
			message: 'conflicting entry name',
		},
		{
			entries: [
				marker,
				['assets/tile.webp', 'one'],
				['assets/tile.webp/child.webp', 'two'],
			],
			message: 'conflicting entry name',
		},
		{
			entries: [marker, ['assets/tile.webp', '/outside', false, 0o120777]],
			message: 'regular ZIP file',
		},
		{
			entries: [marker, ['assets/tile.webp', 'compressed art', true]],
			message: 'compression or encryption',
		},
		{
			entries: [marker, ['assets/asset-registry.json/tile.webp', 'art']],
			message: 'file path used as a directory',
		},
		{
			entries: [marker, ['assets/ASSET-REGISTRY.JSON/tile.webp', 'art']],
			message: 'file path used as a directory',
		},
		{
			entries: [
				marker,
				[
					`${projectFiles.character(scope, 'cat').path}/detail.json`,
					'{"formatVersion":1}',
				],
			],
			message: 'file path used as a directory',
		},
		{
			entries: [
				marker,
				['bible/locations/station.json/detail.json', '{"formatVersion":1}'],
			],
			message: 'file path used as a directory',
		},
		{
			entries: [
				marker,
				['volumes/vol-a/bible/digest.json/detail.json', '{"formatVersion":1}'],
			],
			message: 'file path used as a directory',
		},
	])(
		'rejects malformed or unsafe ZIP directory: $message',
		async ({ entries, message }) => {
			const project = releasedEntries()
			for (const [path] of entries)
				if (path === 'styles.css') project.delete(path)
			await rawArchive([...entries, ...project])
			await expect(openPackage(destination)).rejects.toMatchObject({
				code: 'corrupt_package',
				message: expect.stringContaining(message),
			})
		},
	)

	it.each([
		'../styles.css',
		'/styles.css',
		'D:/styles.css',
		'assets\\tile.webp',
	])('rejects unsafe raw entry %s', async (name) => {
		await invalidNameArchive(name)
		await expect(openPackage(destination)).rejects.toMatchObject({
			code: 'corrupt_package',
		})
	})

	it.each([
		['series.json', '{', 'corrupt_package'],
		[
			'series.json',
			JSON.stringify({ ...series, formatVersion: 2 }),
			'unsupported_format',
		],
		[
			'series.json',
			JSON.stringify({ ...series, formatVersion: 0 }),
			'corrupt_package',
		],
		[
			'series.json',
			JSON.stringify({ ...series, title: false }),
			'corrupt_package',
		],
		[
			workPath,
			JSON.stringify({
				...work,
				version: 1,
				minReaderVersion: packageReaderVersion + 1,
			}),
			'unsupported_reader',
		],
		[
			workPath,
			JSON.stringify({ ...work, workId: workB, version: 1 }),
			'corrupt_package',
		],
		[workPath, JSON.stringify(work), 'corrupt_package'],
		[
			chapterPath,
			JSON.stringify({ formatVersion: 1, chapterId: 'ch-1' }),
			'corrupt_package',
		],
		[
			'glossary.json',
			JSON.stringify({ formatVersion: 1, entries: [false] }),
			'corrupt_package',
		],
	])('checks version and schema for %s (%#)', async (path, value, code) => {
		const entries = releasedEntries().set(path, value)
		await rawArchive([marker, ...entries])
		await expect(openPackage(destination)).rejects.toMatchObject({ code })
	})

	it('rejects missing scenes and files from unlisted works', async () => {
		const entries = releasedEntries()
		entries.delete(scenePath)
		await rawArchive([marker, ...entries])
		await expect(openPackage(destination)).rejects.toThrow('missing scene')
		entries.set(scenePath, 'scene')
		entries.set(
			projectFiles.styles({
				...scope,
				workId: '00000000-0000-4000-8000-000000000004',
			}),
			'orphan',
		)
		await rawArchive([marker, ...entries])
		await expect(openPackage(destination)).rejects.toThrow('not listed')
	})

	it('detects corrupt streamed payloads and never keeps partial extraction', async () => {
		await exportPackage({ projectRoot, destination, scope })
		const bytes = await readFile(destination)
		const offset = bytes.indexOf('WebP bytes')
		expect(offset).toBeGreaterThan(0)
		bytes[offset] ^= 1
		await writeFile(destination, bytes)
		using archive = await openPackage(destination)
		const extracted = join(directory, 'extract')
		await expect(archive.extractTo(extracted)).rejects.toMatchObject({
			code: 'corrupt_package',
		})
		expect(await readdir(directory)).not.toContain('extract')

		await mkdir(extracted)
		await writeFile(join(extracted, 'keep'), 'previous import')
		await expect(archive.extractTo(extracted)).rejects.toMatchObject({
			code: 'write_failed',
		})
		expect(await readFile(join(extracted, 'keep'), 'utf8')).toBe(
			'previous import',
		)
	})

	it('rejects truncated ZIPs', async () => {
		await exportPackage({ projectRoot, destination, scope })
		const bytes = await readFile(destination)
		await writeFile(destination, bytes.subarray(0, bytes.length - 10))
		await expect(openPackage(destination)).rejects.toMatchObject({
			code: 'corrupt_package',
		})
	})

	it('runs a contiguous migration chain independently for each JSON file', () => {
		const source = Object.freeze({ formatVersion: 1, future: true })
		const steps = [
			{
				from: 1,
				to: 2,
				migrate: (file: string) => ({ ...source, formatVersion: 2, file }),
			},
			{
				from: 2,
				to: 3,
				migrate: (_path: string, document: typeof source) => ({
					...document,
					formatVersion: 3,
				}),
			},
		]
		expect(migratePackageJson('series.json', source, steps, 3)).toEqual({
			file: 'series.json',
			formatVersion: 3,
			future: true,
		})
		expect(source.formatVersion).toBe(1)
		expect(() =>
			migratePackageJson('series.json', source, steps.slice(1), 3),
		).toThrow('missing migration')
	})

	it('skips legacy creator uploads under source/references/ on open and import while keeping EPUB illustrations and rejecting bogus/unsafe entries', async () => {
		const legacyEntries: RawEntry[] = [
			marker,
			['source/references/visual-01.png', 'old wizard upload'],
			['source/references/01.png', 'old legacy upload'],
			['source/references/upload-0123456789ab.png', 'old workbench upload'],
			['source/references/illustration-1.png', 'epub illustration copy'],
			...releasedEntries(),
		]
		await rawArchive(legacyEntries)
		using archive = await openPackage(destination)
		const listed = Array.from(archive.entries())
		expect(listed).not.toContain('source/references/visual-01.png')
		expect(listed).not.toContain('source/references/01.png')
		expect(listed).not.toContain('source/references/upload-0123456789ab.png')
		expect(listed).toContain('source/references/illustration-1.png')
		const { projectRoot: importedRoot } = await importProject(
			archive,
			directory,
			directory,
		)
		expect(await readdir(join(importedRoot, 'source/references'))).toEqual([
			'illustration-1.png',
		])
		expect(
			await readFile(
				join(importedRoot, 'source/references/illustration-1.png'),
				'utf8',
			),
		).toBe('epub illustration copy')

		// Bogus entries elsewhere still reject.
		await rawArchive([
			marker,
			['source/references/visual-01.png', 'old wizard upload'],
			['source/production/private.json', '{}'],
			...releasedEntries(),
		])
		await expect(openPackage(destination)).rejects.toMatchObject({
			code: 'corrupt_package',
		})

		// Unsafe entries under source/references/ still reject (symlink, device name, case conflict).
		await rawArchive([
			marker,
			['source/references/visual-01.png', '/outside', true, 0o120777],
			...releasedEntries(),
		])
		await expect(openPackage(destination)).rejects.toMatchObject({
			code: 'corrupt_package',
			message: expect.stringContaining('regular ZIP file'),
		})
		await rawArchive([
			marker,
			['source/references/NUL.png', 'device'],
			...releasedEntries(),
		])
		await expect(openPackage(destination)).rejects.toMatchObject({
			code: 'corrupt_package',
			message: expect.stringContaining('not portable'),
		})
		await rawArchive([
			marker,
			['source/references/visual-01.png', 'one'],
			['source/references/VISUAL-01.png', 'two'],
			...releasedEntries(),
		])
		await expect(openPackage(destination)).rejects.toMatchObject({
			code: 'corrupt_package',
			message: expect.stringContaining('conflicting entry name'),
		})
	})
})
