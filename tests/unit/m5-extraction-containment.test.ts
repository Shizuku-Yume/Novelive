import { createWriteStream } from 'node:fs'
import {
	mkdir,
	mkdtemp,
	readdir,
	readFile,
	rm,
	symlink,
	writeFile,
} from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pipeline } from 'node:stream/promises'
import { packageMimetype } from '@novelive/format/package'
import { openPackage } from '@novelive/format/package/codec'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { ZipFile } from 'yazl'
import {
	assertExtractionWriteContained,
	extractionOutputPath,
	PackageExtractionError,
} from '../../packages/creator/src/share/containment'
import { extractPackageContained } from '../../packages/creator/src/share/extract'
import {
	artPath,
	projectEntries,
	scenePath,
} from '../fixtures/work-packages/series'

let directory: string
let destination: string

beforeEach(async () => {
	directory = await mkdtemp(join(tmpdir(), 'novelive-containment-'))
	destination = join(directory, 'book.novelive')
})
afterEach(() => rm(directory, { recursive: true, force: true }))

type RawEntry = [path: string, value: string, compress?: boolean]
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

async function validArchive() {
	const zip = new ZipFile()
	for (const [path, value, compress = !path.endsWith('.webp')] of [
		marker,
		...releasedEntries(),
	] as RawEntry[])
		zip.addBuffer(Buffer.from(value), path, { compress })
	const complete = pipeline(zip.outputStream, createWriteStream(destination))
	zip.end()
	await complete
}

describe('extractionOutputPath', () => {
	it.each([
		'../escape.txt',
		'a/../../escape.txt',
		'/absolute.txt',
		'C:/drive.txt',
		'back\\slash.txt',
		'empty//segment.txt',
		'trailing/',
	])('rejects the unsafe entry path %s', (path) => {
		expect(() => extractionOutputPath('/tmp/root', path)).toThrow(
			PackageExtractionError,
		)
	})

	it('joins a valid entry path inside the root', () => {
		expect(extractionOutputPath('/tmp/root', 'a/b/c.txt')).toBe(
			join('/tmp/root', 'a', 'b', 'c.txt'),
		)
	})
})

describe('assertExtractionWriteContained', () => {
	it.skipIf(process.platform === 'win32')(
		'rejects a symlinked ancestor resolving outside the destination',
		async () => {
			const outside = join(directory, 'outside')
			await mkdir(outside)
			const root = join(directory, 'root')
			await mkdir(join(root, 'volumes'), { recursive: true })
			await symlink(outside, join(root, 'volumes', 'vol-a'), 'dir')
			await expect(
				assertExtractionWriteContained(root, 'volumes/vol-a/volume.json'),
			).rejects.toBeInstanceOf(PackageExtractionError)
		},
	)

	it.skipIf(process.platform === 'win32')(
		'rejects a symlink several levels deep resolving outside the destination',
		async () => {
			const outside = join(directory, 'outside')
			await mkdir(outside)
			const root = join(directory, 'root')
			await mkdir(join(root, 'assets', 'style'), { recursive: true })
			await symlink(outside, join(root, 'assets', 'style', 'deep'), 'dir')
			await expect(
				assertExtractionWriteContained(
					root,
					'assets/style/deep/nested/file.webp',
				),
			).rejects.toBeInstanceOf(PackageExtractionError)
		},
	)

	it.skipIf(process.platform === 'win32')(
		'rejects a dangling symlink whose missing target lies outside the destination',
		async () => {
			const root = join(directory, 'root')
			await mkdir(join(root, 'volumes'), { recursive: true })
			// The link target does not exist yet: realpath reports ENOENT for it
			// exactly as for a plain missing component, so a walk that stops at
			// the deepest existing ancestor treats the symlink itself as a
			// harmless lexical tail — and a write through it would land outside
			// the root. The containment walk must resolve the dangling link
			// lexically and reject the escape before any byte is written.
			const missingOutside = join(directory, 'outside-not-created')
			await symlink(missingOutside, join(root, 'volumes', 'vol-a'), 'dir')
			await expect(
				assertExtractionWriteContained(root, 'volumes/vol-a/volume.json'),
			).rejects.toBeInstanceOf(PackageExtractionError)
			expect(await readdir(directory)).not.toContain('outside-not-created')
		},
	)

	it.skipIf(process.platform === 'win32')(
		'accepts a dangling symlink whose missing target stays inside the destination',
		async () => {
			const root = join(directory, 'root')
			await mkdir(join(root, 'volumes'), { recursive: true })
			// Same shape, but the missing target is inside the root: containment
			// is not violated, so the write path is accepted and the filesystem
			// itself decides what happens when the write is attempted.
			await symlink(
				join(root, 'real', 'vol-a'),
				join(root, 'volumes', 'vol-a'),
				'dir',
			)
			const output = await assertExtractionWriteContained(
				root,
				'volumes/vol-a/volume.json',
			)
			expect(output).toBe(join(root, 'volumes', 'vol-a', 'volume.json'))
		},
	)

	it.skipIf(process.platform === 'win32')(
		'accepts a symlinked ancestor resolving inside the destination',
		async () => {
			const root = join(directory, 'root')
			await mkdir(join(root, 'real', 'nested'), { recursive: true })
			await symlink(join(root, 'real'), join(root, 'alias'), 'dir')
			const output = await assertExtractionWriteContained(
				root,
				'alias/nested/file.txt',
			)
			expect(output).toBe(join(root, 'alias', 'nested', 'file.txt'))
		},
	)

	it('accepts ordinary paths inside a real destination', async () => {
		const root = join(directory, 'root')
		await mkdir(root)
		const output = await assertExtractionWriteContained(
			root,
			'volumes/vol-a/volume.json',
		)
		expect(output).toBe(join(root, 'volumes', 'vol-a', 'volume.json'))
	})
})

describe('extractPackageContained', () => {
	it('extracts a valid package into a fresh destination', async () => {
		await validArchive()
		using archive = await openPackage(destination)
		const extracted = join(directory, 'extracted')
		await extractPackageContained(archive, extracted)
		expect(await readdir(extracted)).not.toContain('mimetype')
		expect(await readFile(join(extracted, scenePath), 'utf8')).toContain(
			'Rain taps on the glass',
		)
		expect(await readFile(join(extracted, artPath))).toEqual(
			Buffer.from('WebP bytes'),
		)
	})

	it('never keeps a partial extraction after a failure', async () => {
		await validArchive()
		const bytes = await readFile(destination)
		const offset = bytes.indexOf('WebP bytes')
		expect(offset).toBeGreaterThan(0)
		bytes[offset] ^= 1
		const damaged = join(directory, 'damaged.novelive')
		await writeFile(damaged, bytes)
		using archive = await openPackage(damaged)
		const extracted = join(directory, 'extracted')
		await expect(extractPackageContained(archive, extracted)).rejects.toThrow()
		expect(await readdir(directory)).not.toContain('extracted')
	})
})
