import {
	mkdir,
	mkdtemp,
	readdir,
	readFile,
	rm,
	writeFile,
} from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { compile } from '@earendil-works/pi-schema'
import {
	TextReader,
	Uint8ArrayReader,
	Uint8ArrayWriter,
	ZipWriter,
} from '@zip.js/zip.js'
import sharp from 'sharp'
import { afterEach, expect, test } from 'vitest'
import { importCommands } from '../../packages/creator/src/contract/import'
import { DomainProject } from '../../packages/creator/src/domain'
import { SourceIndex } from '../../packages/creator/src/domain/source'
import {
	importFileProject,
	readImportWizard,
	reviseTxtProject,
} from '../../packages/creator/src/import/bootstrap'
import { Project } from '../../packages/creator/src/project'
import { listUsage, workSpend } from '../../packages/creator/src/usage'
import { projectFiles } from '../../packages/format/src/model'
import {
	documentXml,
	paragraph,
	syntheticDocx,
} from '../fixtures/source/docx/synthetic'
import { illustratedBook } from '../fixtures/source/illustrations'

const roots: string[] = []
afterEach(async () => {
	for (const root of roots.splice(0))
		await rm(root, { recursive: true, force: true })
})
async function workspace() {
	const root = await mkdtemp(join(tmpdir(), 'novelive-formats-'))
	roots.push(root)
	return root
}
const fixture = (path: string) =>
	readFile(new URL(`../fixtures/source/${path}`, import.meta.url))
async function epub() {
	const zip = new ZipWriter(new Uint8ArrayWriter())
	for (const [name, text] of Object.entries({
		'META-INF/container.xml':
			'<container><rootfiles><rootfile full-path="book.opf"/></rootfiles></container>',
		'book.opf':
			'<package><metadata/><manifest><item id="body" href="body.xhtml" media-type="application/xhtml+xml"/></manifest><spine><itemref idref="body"/></spine></package>',
		'body.xhtml':
			'<html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/2007/ops"><body><h1>第一章 门</h1><p>她推开门。</p><aside epub:type="footnote"><p>注释不进正文</p></aside><h1>第二章 路</h1><p>路很长。</p></body></html>',
	}))
		await zip.add(name, new TextReader(text))
	return zip.close()
}

test('removes a new project when shutdown prevents registration and allows retry', async () => {
	const root = await workspace()
	const sourcePath = join(root, 'source.md')
	await writeFile(sourcePath, '# 第一章\n\n她推开门。\n')
	const options = { sourcePath, folder: root, title: '门' }
	const cancelled = { code: 'cancelled', message: '创作端正在关闭' }
	await expect(
		importFileProject(options, async (workIds, projectDir) => {
			expect(workIds).toHaveLength(1)
			expect(await readFile(join(projectDir, 'series.json'), 'utf8')).toContain(
				'门',
			)
			throw cancelled
		}),
	).rejects.toEqual(cancelled)
	expect(await readdir(root)).toEqual(['source.md'])
	await expect(importFileProject(options)).resolves.toMatchObject({
		status: 'ready',
		projectDir: join(root, '门'),
	})
})

test.each(['epub', 'docx'] as const)(
	'%s keeps illustration copies and visual idea references as separate lanes',
	async (format) => {
		const root = await workspace()
		const sourcePath = join(root, `source.${format}`)
		await writeFile(sourcePath, await illustratedBook(format, 4))
		const external = join(root, 'external.png')
		await writeFile(
			external,
			await sharp({
				create: { width: 2, height: 2, channels: 3, background: '#ffffff' },
			})
				.png()
				.toBuffer(),
		)
		const result = await importFileProject({
			sourcePath,
			folder: root,
			title: '插图',
		})
		if (result.status !== 'ready') throw new Error('Expected ready')
		expect(compile(importCommands['import.file'].output).check(result)).toBe(
			true,
		)
		expect(result.illustrations).toHaveLength(4)
		expect(result.selectedIllustrations).toEqual([
			'illustration-1',
			'illustration-2',
			'illustration-3',
			'illustration-4',
		])
		// 向导视图的 visualIdea 为空起步，插图与参考图是两条独立清单。
		expect(result.visualIdea).toEqual({ references: [] })
		for (const candidate of result.illustrations) {
			expect(candidate).toMatchObject({ volume: 0, chapter: 0 })
			expect(candidate).not.toHaveProperty('cachePath')
			if (candidate.preview === undefined)
				throw new Error('Expected a preview below the preview cap')
			const preview = await sharp(
				Buffer.from(candidate.preview.split(',')[1], 'base64'),
			).metadata()
			expect(preview.format).toBe('png')
			expect(preview.width).toBeLessThanOrEqual(192)
		}
		await expect(
			reviseTxtProject(result.projectDir, result.layout, ['unknown']),
		).resolves.toMatchObject({
			status: 'error',
			code: 'invalid_illustration_selection',
		})
		await expect(
			reviseTxtProject(result.projectDir, result.layout, [
				'illustration-1',
				'illustration-1',
			]),
		).resolves.toMatchObject({
			status: 'error',
			code: 'invalid_illustration_selection',
		})
		const allFour = await reviseTxtProject(result.projectDir, result.layout, [
			'illustration-1',
			'illustration-2',
			'illustration-3',
			'illustration-4',
		])
		if (allFour.status !== 'ready') throw new Error('Expected a ready wizard')
		expect(allFour.selectedIllustrations).toEqual([
			'illustration-1',
			'illustration-2',
			'illustration-3',
			'illustration-4',
		])
		const selected = await reviseTxtProject(result.projectDir, result.layout, [
			'illustration-2',
		])
		if (selected.status !== 'ready') throw new Error('Expected a ready wizard')
		expect(selected.visualIdea.references).toEqual([])
		expect(selected.selectedIllustrations).toEqual(['illustration-2'])
		using project = await Project.open(result.projectDir)
		// 入选插图的副本落在插图自己的命名空间，与视觉想法的 visual-NN 错开。
		expect(
			(
				await sharp(
					await project.readFile('source/references/illustration-2.png'),
				).metadata()
			).format,
		).toBe('png')
		expect((await readImportWizard(project)).selectedIllustrations).toEqual([
			'illustration-2',
		])
		expect(
			await readdir(join(result.projectDir, 'source/references')),
		).toContain('illustration-2.png')
		const kept = await reviseTxtProject(result.projectDir, result.layout)
		if (kept.status !== 'ready') throw new Error('Expected a ready wizard')
		expect(kept.visualIdea).toEqual(selected.visualIdea)
		expect(kept.selectedIllustrations).toEqual(['illustration-2'])
		const cleared = await reviseTxtProject(result.projectDir, result.layout, [])
		if (cleared.status !== 'ready') throw new Error('Expected a ready wizard')
		expect(cleared.selectedIllustrations).toEqual([])
		expect(cleared.visualIdea.references).toEqual([])
	},
)

test.each(['epub', 'docx'] as const)(
	'%s persists the visual idea through revision and wizard rereads',
	async (format) => {
		const root = await workspace()
		const sourcePath = join(root, `source.${format}`)
		await writeFile(sourcePath, await illustratedBook(format, 1))
		const upload = async (name: string, color: string) => {
			const path = join(root, name)
			await writeFile(
				path,
				await sharp({
					create: { width: 2, height: 2, channels: 3, background: color },
				})
					.png()
					.toBuffer(),
			)
			return path
		}
		const styleRef = await upload('style-ref.png', '#406080')
		const characterRef = await upload('character-ref.png', '#804060')
		const result = await importFileProject({
			sourcePath,
			folder: root,
			title: '插图',
		})
		if (result.status !== 'ready') throw new Error('Expected ready')
		// 输入混着本机绝对路径：revise 复制进工程内 visual-NN 命名空间。
		const revised = await reviseTxtProject(
			result.projectDir,
			result.layout,
			undefined,
			undefined,
			undefined,
			{
				styleId: 'watercolor',
				extraStyleText: '线条细一些',
				references: [styleRef, characterRef],
			},
		)
		if (revised.status !== 'ready') throw new Error('Expected a ready wizard')
		expect(revised.visualIdea).toEqual({
			styleId: 'watercolor',
			extraStyleText: '线条细一些',
			references: [
				'source/references/visual-01.png',
				'source/references/visual-02.png',
			],
		})
		using opened = await Project.open(result.projectDir)
		expect(await opened.readFile('source/references/visual-01.png')).toEqual(
			await readFile(styleRef),
		)
		// 持久化 round trip：重读向导视图拿回同一份视觉想法。
		const reread = await readImportWizard(opened)
		expect(reread.visualIdea).toEqual(revised.visualIdea)
		// 重新核对时工程内路径原样保留——同一份输入收敛到同一批文件名，
		// 不复制第二遍；只换画风文字时参考图清单不动。
		const again = await reviseTxtProject(
			result.projectDir,
			result.layout,
			undefined,
			undefined,
			undefined,
			{ ...revised.visualIdea, extraStyleText: '整体亮一点' },
		)
		if (again.status !== 'ready') throw new Error('Expected a ready wizard')
		expect(again.visualIdea).toEqual({
			...revised.visualIdea,
			extraStyleText: '整体亮一点',
		})
		expect(
			(await readdir(join(result.projectDir, 'source/references'))).sort(),
		).toEqual(['illustration-1.png', 'visual-01.png', 'visual-02.png'])
		// 移出名单的旧 visual-* 文件删除，不留孤儿。
		const dropped = await reviseTxtProject(
			result.projectDir,
			result.layout,
			undefined,
			undefined,
			undefined,
			{ references: ['source/references/visual-02.png'] },
		)
		if (dropped.status !== 'ready') throw new Error('Expected a ready wizard')
		expect(dropped.visualIdea).toEqual({
			references: ['source/references/visual-02.png'],
		})
		expect(
			(await readdir(join(result.projectDir, 'source/references'))).sort(),
		).toEqual(['illustration-1.png', 'visual-02.png'])
	},
)

test('visual idea references reject unsupported formats and the 50-image cap', async () => {
	const root = await workspace()
	const sourcePath = join(root, 'source.txt')
	await writeFile(sourcePath, '第一章\n\n第一段。\n')
	const result = await importFileProject({
		sourcePath,
		folder: root,
		title: '参考图限制',
		encoding: 'utf-8',
	})
	if (result.status !== 'ready') throw new Error('Expected ready')
	const bad = join(root, 'bad.gif')
	await writeFile(bad, 'GIF89a')
	await expect(
		reviseTxtProject(
			result.projectDir,
			result.layout,
			undefined,
			undefined,
			undefined,
			{ references: [bad] },
		),
	).resolves.toMatchObject({
		status: 'error',
		code: 'unsupported_reference_format',
	})
	const sample = await sharp({
		create: { width: 2, height: 2, channels: 3, background: '#112233' },
	})
		.png()
		.toBuffer()
	const fiftyOne = await Promise.all(
		Array.from({ length: 51 }, async (_, i) => {
			const path = join(root, `ref-${i}.png`)
			await writeFile(path, sample)
			return path
		}),
	)
	await expect(
		reviseTxtProject(
			result.projectDir,
			result.layout,
			undefined,
			undefined,
			undefined,
			{ references: fiftyOne },
		),
	).resolves.toMatchObject({ status: 'error', code: 'reference_limit' })
	await expect(
		readdir(join(result.projectDir, 'source/references')),
	).rejects.toThrow()
	const ten = await reviseTxtProject(
		result.projectDir,
		result.layout,
		undefined,
		undefined,
		undefined,
		{ references: fiftyOne.slice(0, 10) },
	)
	if (ten.status !== 'ready') throw new Error('Expected a ready wizard')
	expect(ten.visualIdea.references).toHaveLength(10)
	expect(
		await readdir(join(result.projectDir, 'source/references')),
	).toHaveLength(10)
})

test.each(['epub', 'docx'] as const)(
	'%s surfaces invalid images as findings and imports every illustration',
	async (format) => {
		const root = await workspace()
		const sourcePath = join(root, `source.${format}`)
		await writeFile(
			sourcePath,
			await illustratedBook(
				format,
				2,
				new TextEncoder().encode('<svg>not an image'),
			),
		)
		const invalid = await importFileProject({
			sourcePath,
			folder: root,
			title: '无图片',
		})
		// Undecodable images no longer vanish: each one is a wizard finding.
		expect(invalid).toMatchObject({
			status: 'ready',
			illustrations: [],
			selectedIllustrations: [],
		})
		if (invalid.status !== 'ready') throw new Error('Expected ready')
		expect(invalid.findings.length).toBeGreaterThanOrEqual(2)
		expect(
			invalid.findings.some((finding) => finding.note.includes('无法解码')),
		).toBe(true)
		// Every illustration imports; only the rendered previews are capped.
		await writeFile(sourcePath, await illustratedBook(format, 42))
		const full = await importFileProject({
			sourcePath,
			folder: root,
			title: '图片上限',
		})
		if (full.status !== 'ready') throw new Error('Expected ready')
		expect(full.illustrations).toHaveLength(42)
		expect(
			full.illustrations.filter((candidate) => candidate.preview !== undefined),
		).toHaveLength(42)
		expect(full.visualIdea).toEqual({ references: [] })
	},
)

test.each(['txt', 'epub', 'md', 'markdown', 'docx', 'pdf'])(
	'%s reaches the disk wizard and preserves layout and notes on revision',
	async (extension) => {
		const root = await workspace()
		const bytes =
			extension === 'txt'
				? await fixture('txt/multivolume.txt')
				: extension === 'md' || extension === 'markdown'
					? await fixture('markdown/multivolume.md')
					: extension === 'pdf'
						? await fixture('pdf/notes.pdf')
						: extension === 'epub'
							? await epub()
							: await syntheticDocx({
									'word/document.xml': documentXml(
										paragraph('第一卷 风', '<w:pStyle w:val="Heading1"/>') +
											paragraph('第一章 门', '<w:pStyle w:val="Heading2"/>') +
											paragraph('她推开门。') +
											paragraph('注：注释不进正文') +
											paragraph('第二卷 雨', '<w:pStyle w:val="Heading1"/>') +
											paragraph('第二章 路', '<w:pStyle w:val="Heading2"/>') +
											paragraph('路很长。'),
									),
								})
		const sourcePath = join(root, `source.${extension.toUpperCase()}`)
		await writeFile(sourcePath, bytes)
		const result = await importFileProject({
			sourcePath,
			folder: root,
			title: '五种格式',
			encoding: 'utf-8',
		})
		expect(compile(importCommands['import.file'].output).check(result)).toBe(
			true,
		)
		if (result.status !== 'ready') throw new Error('Expected ready')
		expect(result.illustrations).toEqual([])
		expect(result.selectedIllustrations).toEqual([])
		expect(result.format).toBe(
			['md', 'markdown'].includes(extension) ? 'markdown' : extension,
		)
		expect(result.encoding).toBe(extension === 'txt' ? 'utf-8' : undefined)
		expect(result.workIds).toHaveLength(result.layout.volumes.length)
		expect(new Set(result.workIds).size).toBe(result.workIds.length)
		expect(result.paragraphs).toBeGreaterThan(0)
		using project = await Project.open(result.projectDir)
		expect(
			await project.readFile(
				projectFiles.original(
					extension === 'markdown'
						? 'md'
						: (extension as 'txt' | 'epub' | 'md' | 'docx' | 'pdf'),
				),
			),
		).toEqual(Buffer.from(bytes))
		const contents = async () => {
			const files = await readdir(join(result.projectDir, 'source/chapters'))
			return Object.fromEntries(
				await Promise.all(
					files.map(async (name) => [
						name,
						await readFile(
							join(result.projectDir, 'source/chapters', name),
							'utf8',
						),
					]),
				),
			)
		}
		const before = await contents()
		if (extension === 'docx' || extension === 'epub') {
			expect(
				Object.entries(before)
					.filter(([name]) => !name.includes('.notes.'))
					.map(([, text]) => text)
					.join(''),
			).not.toContain('注释不进正文')
			expect(
				Object.entries(before)
					.filter(([name]) => name.includes('.notes.'))
					.map(([, text]) => text)
					.join(''),
			).toContain('注释不进正文')
		}
		const revised = await reviseTxtProject(result.projectDir, {
			...result.layout,
			title: '修订',
			chapters: result.layout.chapters.map((chapter, i) => ({
				...chapter,
				title: `章节 ${i + 1}`,
			})),
		})
		if (revised.status !== 'ready') throw new Error('Expected a ready wizard')
		expect(revised.format).toBe(result.format)
		expect(revised.workIds).toEqual(result.workIds)
		expect(revised.layout.title).toBe('修订')
		expect(await contents()).toEqual(before)
	},
)

test('scanned and blank PDFs return unsupported without creating a project', async () => {
	for (const name of ['image-only', 'blank']) {
		const root = await workspace()
		const sourcePath = join(root, 'scan.pdf')
		await writeFile(sourcePath, await fixture(`pdf/${name}.pdf`))
		const result = await importFileProject({
			sourcePath,
			folder: root,
			title: '扫描',
		})
		expect(result).toEqual({
			status: 'unsupported',
			format: 'pdf',
			reason: 'no_extractable_text',
		})
		expect(compile(importCommands['import.file'].output).check(result)).toBe(
			true,
		)
		expect(await readdir(root)).toEqual(['scan.pdf'])
	}
})

test('unsupported extensions and corrupt files leave no project', async () => {
	const codes: Record<string, string> = {
		html: 'unsupported_source_format',
		epub: 'invalid_epub',
		docx: 'invalid_docx',
		pdf: 'invalid_pdf',
		md: 'markdown_encoding',
	}
	for (const extension of ['html', 'epub', 'docx', 'pdf', 'md']) {
		const root = await workspace()
		const sourcePath = join(root, `broken.${extension}`)
		await writeFile(sourcePath, Buffer.from([0xff, 0xfe, 0]))
		await expect(
			importFileProject({
				sourcePath,
				folder: root,
				title: '损坏',
			}),
		).resolves.toMatchObject({ status: 'error', code: codes[extension] })
		expect(await readdir(root)).toEqual([`broken.${extension}`])
	}
})

test('only TXT returns encoding choices', async () => {
	const root = await workspace()
	const sourcePath = join(root, 'ambiguous.txt')
	await writeFile(sourcePath, Buffer.from('a4a4', 'hex'))
	const result = await importFileProject({
		sourcePath,
		folder: root,
		title: '编码',
	})
	expect(result.status).toBe('encoding')
	expect(await readdir(root)).toEqual(['ambiguous.txt'])
})

test('epub with a corrupt nav document and an undecodable image surfaces both as wizard findings', async () => {
	const root = await workspace()
	const sourcePath = join(root, 'broken.epub')
	const zip = new ZipWriter(new Uint8ArrayWriter())
	const entries: [string, string | Uint8Array][] = [
		[
			'META-INF/container.xml',
			'<container><rootfiles><rootfile full-path="book.opf"/></rootfiles></container>',
		],
		[
			'book.opf',
			'<package><metadata/><manifest><item id="body" href="body.xhtml" media-type="application/xhtml+xml"/><item id="nav" href="nav.xhtml" properties="nav" media-type="application/xhtml+xml"/><item id="img" href="images/cover.png" media-type="image/png"/></manifest><spine><itemref idref="body"/></spine></package>',
		],
		[
			'body.xhtml',
			'<html xmlns="http://www.w3.org/1999/xhtml"><body><h1>第一章 门</h1><p>她推开门。</p><img src="images/cover.png"/></body></html>',
		],
		// The nav document is unclosed XML: parsing it throws, and the chapter
		// structure falls back to headings — but the failure must reach the
		// wizard instead of degrading silently.
		['nav.xhtml', '<html xmlns="http://www.w3.org/1999/xhtml"><body><nav>'],
		// Bytes that sharp cannot decode behind a .png name.
		['images/cover.png', new TextEncoder().encode('definitely not a png')],
	]
	for (const [name, data] of entries)
		await zip.add(
			name,
			typeof data === 'string'
				? new TextReader(data)
				: new Uint8ArrayReader(data),
		)
	await writeFile(sourcePath, await zip.close())
	const result = await importFileProject({
		sourcePath,
		folder: root,
		title: '破损',
	})
	if (result.status !== 'ready') throw new Error('Expected ready')
	expect(compile(importCommands['import.file'].output).check(result)).toBe(true)
	// Neither failure is fatal: the import completes, no illustration imports,
	// and both problems arrive as findings without a paragraph anchor.
	expect(result.illustrations).toEqual([])
	const notes = result.findings.map((finding) => finding.note)
	expect(
		notes.some((note) => note.includes('导航') && note.includes('解析失败')),
	).toBe(true)
	expect(
		notes.some(
			(note) => note.includes('images/cover.png') && note.includes('无法解码'),
		),
	).toBe(true)
	for (const finding of result.findings)
		if (finding.note.includes('解析失败') || finding.note.includes('无法解码'))
			expect(finding.paragraph).toBeUndefined()
	// The findings persist in the import report and reappear when the wizard
	// is read back from disk.
	using project = await Project.open(result.projectDir)
	const reread = await readImportWizard(project)
	expect(reread.findings.map((finding) => finding.note)).toEqual(notes)
})

test('an aborted revision leaves no orphan visual references and the retry converges', async () => {
	const root = await workspace()
	const sourcePath = join(root, 'source.txt')
	await writeFile(sourcePath, '第一章\n正文。\n')
	const upload = async (name: string, color: string) => {
		const path = join(root, name)
		await writeFile(
			path,
			await sharp({
				create: { width: 2, height: 2, channels: 3, background: color },
			})
				.png()
				.toBuffer(),
		)
		return path
	}
	const first = await upload('first.png', '#406080')
	const second = await upload('second.png', '#804060')
	const result = await importFileProject({
		sourcePath,
		folder: root,
		title: '中断',
		encoding: 'utf-8',
	})
	if (result.status !== 'ready') throw new Error('Expected ready')
	// 复制循环逐张检查信号：第一张复制完成后取消命中，visual-01 落盘
	// 而 visual-02 与报告都从未落盘——visual-01 从此是名单外的孤儿。
	// 复制用的是名单阶段已读入内存的字节，上传文件本身的大小不影响
	// 取消时序：取消信号在第一章复制后的检查点生效即可。
	const controller = new AbortController()
	const uploads = [first, second]
	const revision = reviseTxtProject(
		result.projectDir,
		result.layout,
		undefined,
		undefined,
		controller.signal,
		{ references: uploads },
	)
	// 复制循环的任一检查点生效都是合法的中断现场：这里在核对启动后
	// 立即中止——无论它落在第一张复制前后，最终断言都一样（无孤儿，
	// 或带一个孤儿按中断现场重跑收敛）。
	controller.abort()
	await expect(revision).rejects.toMatchObject({ code: 'cancelled' })
	// 取消后的工程：报告里的名单仍是初始的空（首次核对），visual-* 文件
	// 要么没有（取消在第一张复制前）要么有一个孤儿 visual-01（取消在第
	// 一张复制后）。两种现场的重跑都必须收敛到同一盘文件。
	const interrupted = await readdir(
		join(result.projectDir, 'source/references'),
	).catch(() => [] as string[])
	expect(
		interrupted.filter((file) => file.startsWith('visual-')).length,
	).toBeLessThanOrEqual(1)
	using project = await Project.open(result.projectDir)
	// 重跑同一份输入：孤儿占住的序号跳开，名单与文件收敛到唯一解。
	const revised = await reviseTxtProject(
		result.projectDir,
		result.layout,
		undefined,
		undefined,
		undefined,
		{ references: uploads },
	)
	if (revised.status !== 'ready') throw new Error('Expected a ready wizard')
	const expected = interrupted.length
		? ['visual-02.png', 'visual-03.png']
		: ['visual-01.png', 'visual-02.png']
	expect(revised.visualIdea.references).toEqual(
		expected.map((file) => `source/references/${file}`),
	)
	expect(
		(await readdir(join(result.projectDir, 'source/references'))).sort(),
	).toEqual(expected.sort())
	expect(await project.readFile(`source/references/${expected[0]}`)).toEqual(
		await readFile(first),
	)
	// 再跑一遍：已入库路径原样保留，不复制第二遍，目录不增不减。
	const again = await reviseTxtProject(
		result.projectDir,
		result.layout,
		undefined,
		undefined,
		undefined,
		{ references: revised.visualIdea.references },
	)
	if (again.status !== 'ready') throw new Error('Expected a ready wizard')
	expect(again.visualIdea.references).toEqual(revised.visualIdea.references)
	expect(
		(await readdir(join(result.projectDir, 'source/references'))).sort(),
	).toEqual(expected.sort())
	// 取消在重写窗口之前命中（信号已中止的完整调用）什么都不写：文件
	// 与报告保持原样。
	const cancelled = new AbortController()
	cancelled.abort()
	await expect(
		reviseTxtProject(
			result.projectDir,
			result.layout,
			undefined,
			undefined,
			cancelled.signal,
			{ references: [first] },
		),
	).rejects.toMatchObject({ code: 'cancelled' })
	expect(
		(await readdir(join(result.projectDir, 'source/references'))).sort(),
	).toEqual(expected.sort())
	expect((await readImportWizard(project)).visualIdea.references).toEqual(
		revised.visualIdea.references,
	)
})

test('duplicate visual idea references are deduplicated and rejected by the command schema', async () => {
	const root = await workspace()
	const sourcePath = join(root, 'source.txt')
	await writeFile(sourcePath, '第一章\n正文。\n')
	const upload = join(root, 'same.png')
	await writeFile(
		upload,
		await sharp({
			create: { width: 2, height: 2, channels: 3, background: '#406080' },
		})
			.png()
			.toBuffer(),
	)
	const result = await importFileProject({
		sourcePath,
		folder: root,
		title: '重复',
		encoding: 'utf-8',
	})
	if (result.status !== 'ready') throw new Error('Expected ready')
	// 直接调用路径（不经 IPC 契约）的重复输入去重保序：同一张图只复制
	// 一份，名单里也只出现一次。
	const revised = await reviseTxtProject(
		result.projectDir,
		result.layout,
		undefined,
		undefined,
		undefined,
		{ references: [upload, upload] },
	)
	if (revised.status !== 'ready') throw new Error('Expected a ready wizard')
	expect(revised.visualIdea.references).toEqual([
		'source/references/visual-01.png',
	])
	expect(await readdir(join(result.projectDir, 'source/references'))).toEqual([
		'visual-01.png',
	])
	// IPC 边界（registry 的 input 校验）按 uniqueItems 拒收重复名单——
	// 重复路径在到达 revise 之前就被命令层挡下。
	const schema = compile(importCommands['import.revise'].input)
	expect(
		schema.check({
			projectDir: result.projectDir,
			layout: result.layout,
			visualIdea: { references: ['/tmp/a.png', '/tmp/a.png'] },
		}),
	).toBe(false)
	expect(
		schema.check({
			projectDir: result.projectDir,
			layout: result.layout,
			visualIdea: { references: ['/tmp/a.png', '/tmp/b.png'] },
		}),
	).toBe(true)
})
test('importFileProject initializes unified DomainProject project.db without editor.db split-brain', async () => {
	const root = await workspace()
	const sourcePath = join(root, 'novel.md')
	await writeFile(
		sourcePath,
		'# 第一章 雨夜\n\n灯火摇曳，雨滴敲打窗棂。\n\n# 第二章 晨曦\n\n雾气散去。\n',
	)
	const result = await importFileProject({
		sourcePath,
		folder: root,
		title: '统一库测试',
	})
	if (result.status !== 'ready') throw new Error('Expected ready')

	// Opening via DomainProject succeeds immediately with work, chapters, plan, anchor sessions & source_paragraph
	using domain = await DomainProject.open(result.projectDir)
	const work = domain.store.getWork(result.workId)
	expect(work).toMatchObject({
		workId: result.workId,
		title: '统一库测试',
		status: 'idle',
		revision: 1,
	})
	const chapters = domain.store.listChapters(result.workId)
	expect(
		chapters.map((c) => [c.chapterId, c.seq, c.status, c.published]),
	).toEqual([
		['ch0001', 1, 'pending', false],
		['ch0002', 2, 'pending', false],
	])
	const plan = domain.store.getWorkflowPlan(
		result.workId,
		'work',
		result.workId,
	)
	expect(plan?.steps.length).toBeGreaterThan(0)
	const producer = domain.store.findSessionByAnchor(
		result.workId,
		'producer',
		'work',
		result.workId,
	)
	const imported = domain.database
		.prepare(
			'SELECT DISTINCT import_id FROM source_anchor WHERE source_work_id=?',
		)
		.all(result.workId)
	expect(imported).toHaveLength(1)
	expect(imported[0].import_id).not.toBe(result.workId)
	const archivist = domain.store.findSessionByAnchor(
		result.workId,
		'archivist',
		'import',
		String(imported[0].import_id),
	)
	expect(producer).toBeDefined()
	expect(archivist).toBeDefined()
	if (!producer) throw new Error('Expected producer session')
	expect(domain.store.listSessionEntries(producer.sessionId)).toHaveLength(1)

	const hits = new SourceIndex(domain.database).search(
		result.workId,
		'雨滴敲打',
	)
	expect(hits.hits).toHaveLength(1)
	expect(hits.hits[0]?.chapterId).toBe('ch0001')

	// Record usage & stale asset via DomainProject and verify usage.list/workSpend read them without editor.db
	domain.store.recordUsage({
		workId: result.workId,
		sessionId: producer.sessionId,
		role: 'writer',
		model: 'test-model',
		connection: 'Provider / Fast',
		inputTokens: 120,
		outputTokens: 45,
		requestKey: 'test-writer-request',
		kind: 'text',
		now: 123456,
	})
	domain.store.upsertAsset({
		workId: result.workId,
		assetId: 'hero/base',
		kind: 'character',
		scopeLevel: 'work',
		scopeId: result.workId,
		filePath: 'assets/hero/base.webp',
		status: 'stale',
	})

	// Project.open must NOT spawn editor.db
	using opened = await Project.open(result.projectDir)
	expect(opened.root).toBe(result.projectDir)
	expect(await readdir(result.projectDir)).not.toContain('editor.db')

	const profile = join(root, 'profile')
	await mkdir(join(profile, 'projects'), { recursive: true })
	await writeFile(join(profile, 'projects', result.workId), result.projectDir)

	const usage = await listUsage(profile)
	expect(usage.records).toHaveLength(1)
	expect(usage.records[0]?.usage).toMatchObject({
		kind: 'text',
		phase: 'write',
		provider: 'Provider',
		connection: 'Provider / Fast',
		inputTokens: 120,
		outputTokens: 45,
		requestCount: 1,
	})
	expect(usage.staleAssets).toEqual([
		{ workId: result.workId, assetKey: 'hero/base' },
	])
	const spend = await workSpend(profile, result.workId)
	expect(spend.totals).toMatchObject({
		inputTokens: 120,
		outputTokens: 45,
		requestCount: 1,
	})
})
