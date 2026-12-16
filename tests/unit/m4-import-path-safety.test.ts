import { mkdir, mkdtemp, rm, stat, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { TextReader, Uint8ArrayWriter, ZipWriter } from '@zip.js/zip.js'
import { afterEach, expect, test } from 'vitest'
import { extractDocx } from '../../packages/creator/src/import/docx'
import { extractEpub } from '../../packages/creator/src/import/epub'
import {
	assertContainedPath,
	ImportPathEscapeError,
} from '../../packages/creator/src/import/paths'
import { importFileProject } from '../../packages/creator/src/import/wizard'
import {
	documentXml,
	paragraph,
	syntheticDocx,
} from '../fixtures/source/docx/synthetic'

const roots: string[] = []
afterEach(async () => {
	for (const root of roots.splice(0))
		await rm(root, { recursive: true, force: true })
})

async function epubWith(
	entries: Record<string, string>,
	symlinkEntry?: { name: string; target: string },
) {
	const zip = new ZipWriter(new Uint8ArrayWriter())
	for (const [name, text] of Object.entries(entries))
		await zip.add(name, new TextReader(text))
	if (symlinkEntry)
		await zip.add(symlinkEntry.name, new TextReader(symlinkEntry.target), {
			unixMode: 0o120777,
		})
	return zip.close()
}

// zip.js refuses to write hostile entry names, so zip-slip fixtures patch
// the filename bytes of a same-length placeholder after writing.
async function patchedNameZip(
	entries: Record<string, string>,
	patch: { from: string; to: string },
) {
	const zip = new ZipWriter(new Uint8ArrayWriter())
	for (const [name, text] of Object.entries(entries))
		await zip.add(name, new TextReader(text))
	const bytes = new Uint8Array(await zip.close())
	const from = new TextEncoder().encode(patch.from)
	const to = new TextEncoder().encode(patch.to)
	if (from.length !== to.length)
		throw new Error('Patch names must be same length')
	const out = new Uint8Array(bytes)
	const positions: number[] = []
	for (let i = 0; i + from.length <= bytes.length; i++) {
		if (from.every((byte, j) => bytes[i + j] === byte)) positions.push(i)
	}
	if (!positions.length)
		throw new Error('Placeholder name not found in archive')
	for (const position of positions) out.set(to, position)
	return out
}

const epubFiles: Record<string, string> = {
	mimetype: 'application/epub+zip',
	'META-INF/container.xml':
		'<container><rootfiles><rootfile full-path="OPS/book.opf"/></rootfiles></container>',
	'OPS/book.opf':
		'<package xmlns:dc="http://purl.org/dc/elements/1.1/"><metadata><dc:title>Synthetic</dc:title></metadata><manifest><item id="body" href="chapter.xhtml" media-type="application/xhtml+xml"/></manifest><spine><itemref idref="body"/></spine></package>',
	'OPS/chapter.xhtml':
		'<html xmlns="http://www.w3.org/1999/xhtml"><body><p>Body text.</p></body></html>',
}

test('EPUB archive with a zip-slip entry name is rejected', async () => {
	const bytes = await patchedNameZip(
		{ ...epubFiles, 'x/xescape.xhtml': '<p/>' },
		{ from: 'x/xescape.xhtml', to: '../escape.xhtml' },
	)
	await expect(extractEpub(bytes)).rejects.toMatchObject({
		code: 'invalid_epub',
	})
})

test('EPUB archive with an absolute-path entry name is rejected', async () => {
	const bytes = await patchedNameZip(
		{ ...epubFiles, 'aabs.xhtml': '<p/>' },
		{ from: 'aabs.xhtml', to: '/abs.xhtml' },
	)
	await expect(extractEpub(bytes)).rejects.toMatchObject({
		code: 'invalid_epub',
	})
})

test('EPUB archive with a symlink entry is rejected even when the target stays inside', async () => {
	const bytes = await epubWith(epubFiles, {
		name: 'OPS/link.xhtml',
		target: 'chapter.xhtml',
	})
	await expect(extractEpub(bytes)).rejects.toMatchObject({
		code: 'invalid_epub',
		message: expect.stringContaining('Symlink'),
	})
})

test('EPUB archive with a symlink entry targeting an outside path is rejected', async () => {
	const bytes = await epubWith(epubFiles, {
		name: 'OPS/evil.xhtml',
		target: '/etc/passwd',
	})
	await expect(extractEpub(bytes)).rejects.toMatchObject({
		code: 'invalid_epub',
	})
})

test('DOCX archive with a zip-slip entry name is rejected', async () => {
	const zip = new ZipWriter(new Uint8ArrayWriter())
	await zip.add('../../evil.xml', new TextReader('<p/>'))
	await zip.add(
		'word/document.xml',
		new TextReader(documentXml(paragraph('正文'))),
	)
	const bytes = await zip.close()
	await expect(extractDocx(bytes)).rejects.toMatchObject({
		code: 'invalid_docx',
	})
})

test('DOCX archive with a symlink entry is rejected', async () => {
	const zip = new ZipWriter(new Uint8ArrayWriter())
	await zip.add('word/link.xml', new TextReader('/etc/passwd'), {
		unixMode: 0o120777,
	})
	await zip.add(
		'word/document.xml',
		new TextReader(documentXml(paragraph('正文'))),
	)
	const bytes = await zip.close()
	await expect(extractDocx(bytes)).rejects.toMatchObject({
		code: 'invalid_docx',
		message: expect.stringContaining('Symlink'),
	})
})

test('DOCX archive with clean entry names still extracts', async () => {
	const bytes = await syntheticDocx({
		'word/document.xml': documentXml(paragraph('正文。')),
	})
	const result = await extractDocx(bytes)
	expect(result.status).toBe('ready')
})

test('assertContainedPath accepts a child inside the canonical root', async () => {
	const root = await mkdtemp(join(tmpdir(), 'novelive-contain-'))
	roots.push(root)
	// The child does not exist yet: a not-yet-existing target inside the
	// root is not a violation and the check accepts it.
	await expect(
		assertContainedPath(root, join(root, 'project')),
	).resolves.toBeUndefined()
})

test('assertContainedPath rejects a candidate escaping through .. segments', async () => {
	const root = await mkdtemp(join(tmpdir(), 'novelive-contain-'))
	roots.push(root)
	await expect(
		assertContainedPath(root, join(root, '..', 'escape')),
	).rejects.toBeInstanceOf(ImportPathEscapeError)
})

test('assertContainedPath rejects a write whose parent chain carries an escaping symlink', async () => {
	const root = await mkdtemp(join(tmpdir(), 'novelive-contain-'))
	roots.push(root)
	const outside = await mkdtemp(join(tmpdir(), 'novelive-outside-'))
	roots.push(outside)
	// root/linked points outside the root; a write under it must be rejected.
	await symlink(outside, join(root, 'linked'))
	await expect(
		assertContainedPath(root, join(root, 'linked', 'project')),
	).rejects.toBeInstanceOf(ImportPathEscapeError)
})

test('assertContainedPath rejects a symlink planted exactly at the target pointing outside', async () => {
	const root = await mkdtemp(join(tmpdir(), 'novelive-contain-'))
	roots.push(root)
	const outside = await mkdtemp(join(tmpdir(), 'novelive-outside-'))
	roots.push(outside)
	// The candidate itself is the symlink: the walk must examine the final
	// component, not just its parent chain — the import target is a
	// directory an attacker can pre-plant.
	await symlink(outside, join(root, 'project'))
	await expect(
		assertContainedPath(root, join(root, 'project')),
	).rejects.toBeInstanceOf(ImportPathEscapeError)
})

test('assertContainedPath rejects a dangling symlink planted exactly at the target pointing outside', async () => {
	const root = await mkdtemp(join(tmpdir(), 'novelive-contain-'))
	roots.push(root)
	// The link target does not exist: realpath reports ENOENT for it exactly
	// as for a plain missing component, so a walk that skips the final
	// component — or one that treats the dangling link as a missing lexical
	// tail — accepts the path and the project lands outside the root.
	await symlink(join(root, '..', 'outside-not-created'), join(root, 'project'))
	await expect(
		assertContainedPath(root, join(root, 'project')),
	).rejects.toBeInstanceOf(ImportPathEscapeError)
})

test('assertContainedPath accepts a symlink planted exactly at the target pointing inside the root', async () => {
	const root = await mkdtemp(join(tmpdir(), 'novelive-contain-'))
	roots.push(root)
	const inside = join(root, 'real')
	await mkdir(inside)
	// A symlink at the target resolving inside the root is not an escape.
	await symlink(inside, join(root, 'project'))
	await expect(
		assertContainedPath(root, join(root, 'project')),
	).resolves.toBeUndefined()
})

test('assertContainedPath follows a symlinked root itself consistently', async () => {
	const base = await mkdtemp(join(tmpdir(), 'novelive-contain-'))
	roots.push(base)
	const real = join(base, 'real')
	await mkdir(real)
	const link = join(base, 'link')
	await symlink(real, link)
	// The root itself is a symlink; content inside its canonical target is fine.
	await expect(
		assertContainedPath(link, join(link, 'project')),
	).resolves.toBeUndefined()
	// …but a candidate outside the canonical root is still rejected.
	await expect(
		assertContainedPath(link, join(base, 'escape')),
	).rejects.toBeInstanceOf(ImportPathEscapeError)
})

test('importFileProject completes through a symlinked destination folder (canonicalized containment)', async () => {
	const base = await mkdtemp(join(tmpdir(), 'novelive-import-'))
	roots.push(base)
	const real = join(base, 'real-dest')
	await mkdir(real)
	const folder = join(base, 'dest-link')
	await symlink(real, folder)
	const sourcePath = join(base, 'book.txt')
	await writeFile(sourcePath, '第一章 开始\n\n正文内容。')
	// A symlinked destination folder is legitimate user input: the canonical
	// project root stays inside the canonical folder, so the import proceeds.
	const result = await importFileProject({
		sourcePath,
		folder,
		title: '目标',
		encoding: 'utf-8',
	})
	if (result.status === 'error')
		throw new Error(`Import failed: ${result.code}`)
	expect(result.status).toBe('ready')
})

test('importFileProject creates a missing destination folder (and parents) before containment', async () => {
	const base = await mkdtemp(join(tmpdir(), 'novelive-import-'))
	roots.push(base)
	const sourcePath = join(base, 'book.txt')
	await writeFile(sourcePath, '第一章 开始\n\n正文内容。')
	// 默认工程目录（文档/Novelive）在首跑时不存在：导入负责把目标文件夹
	// 连同父目录建好，containment 随后在已存在的根上做 realpath 校验。
	const result = await importFileProject({
		sourcePath,
		folder: join(base, 'missing-dest', 'Novelive'),
		title: '目标',
		encoding: 'utf-8',
	})
	if (result.status === 'error')
		throw new Error(`Import failed: ${result.code}`)
	expect(result.status).toBe('ready')
	if (result.status !== 'ready') return
	await stat(join(result.projectDir, 'project.db'))
})
