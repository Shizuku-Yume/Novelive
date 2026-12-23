import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { formatVersion, projectFiles } from '@novelive/format/model'
import {
	TextReader,
	Uint8ArrayReader,
	Uint8ArrayWriter,
	ZipWriter,
} from '@zip.js/zip.js'
import sharp from 'sharp'
import { expect, it } from 'vitest'
import { createCreatorRuntime } from '../../../packages/creator/src/app'
import type { CommandOutput } from '../../../packages/creator/src/contract'
import { createArtPaintTool } from '../../../packages/creator/src/crew/tools/art/paint'
import { createSourceScreenIllustrationsTool } from '../../../packages/creator/src/crew/tools/source/screen-illustrations'
import {
	illustrationFiles,
	illustrationSources,
	importArchivistScreening,
	screenIllustrations,
} from '../../../packages/creator/src/domain/illustrations'
import { DomainProject } from '../../../packages/creator/src/domain/project'
import {
	bindDecision,
	crewHarness,
	readyOutline,
} from '../../fixtures/crew-decisions'
import { kernelSseTurn } from '../../fixtures/kernel-sse'
import { createTestCipher } from '../../fixtures/test-cipher'

const chapterSizes = [4, 5, 3, 5]
const total = chapterSizes.reduce((sum, n) => sum + n, 0)
const rgb = (i: number) => [16 + i * 11, 179 - i * 7, 26 + i * 9]
const id = (i: number) => `illustration-${i + 1}`
async function png(i: number, width = 54) {
	const [r, g, b] = rgb(i)
	return sharp({
		create: { width, height: 38, channels: 3, background: { r, g, b } },
	})
		.png()
		.toBuffer()
}

async function epub(root: string, damaged = false) {
	const zip = new ZipWriter(new Uint8ArrayWriter())
	await zip.add(
		'META-INF/container.xml',
		new TextReader(
			'<container><rootfiles><rootfile full-path="book.opf"/></rootfiles></container>',
		),
	)
	const names = Array.from(
		{ length: total },
		(_, i) => `plate-${total - i}.png`,
	)
	const manifest = names
		.map(
			(name, i) => `<item id="pic${i}" href="${name}" media-type="image/png"/>`,
		)
		.reverse()
		.join('')
	await zip.add(
		'book.opf',
		new TextReader(
			`<package><metadata/><manifest><item id="body" href="body.xhtml" media-type="application/xhtml+xml"/>${manifest}</manifest><spine><itemref idref="body"/></spine></package>`,
		),
	)
	let start = 0
	const html = chapterSizes
		.map((count, i) => {
			const images = names
				.slice(start, start + count)
				.map((name, n) =>
					n % 2 ? `<img src="${name}"/>` : `<svg><image href="${name}"/></svg>`,
				)
				.join('')
			start += count
			return `<h1>第${'一二三四'[i]}章 桥${i + 1}</h1><p>河水从这里流过。${images}${i === 0 ? `<img src="${names[0]}"/>` : ''}</p><p>桥边有一棵树。</p>`
		})
		.join('')
	await zip.add(
		'body.xhtml',
		new TextReader(`<html><body>${html}</body></html>`),
	)
	for (const [i, name] of names.entries())
		await zip.add(
			name,
			new Uint8ArrayReader(
				damaged && i === 0
					? Buffer.from('坏图')
					: await png(i, i === total - 1 ? 1600 : 54),
			),
		)
	const path = join(root, damaged ? '断桥.epub' : '过桥.epub')
	await writeFile(path, await zip.close())
	return path
}
async function withBook(
	run: (
		project: DomainProject,
		workId: string,
		root: string,
		workIds: string[],
	) => Promise<void>,
	multi = false,
) {
	const root = await mkdtemp(join(tmpdir(), 'nl-f3-'))
	const host = createCreatorRuntime({
		dataDir: join(root, 'data'),
		generation: 1,
		cipher: createTestCipher(),
		keychainAvailable: true,
	})
	try {
		const sourcePath = await epub(root, multi)
		const result = (await host.registry.run(
			'import.file',
			{
				sourcePath,
				...(multi ? { sourcePaths: [sourcePath, await epub(root)] } : {}),
				title: '过桥',
				folder: root,
			},
			new AbortController().signal,
		)) as CommandOutput<'import.file'>
		if (result.status !== 'ready') throw new Error(JSON.stringify(result))
		const project = await DomainProject.open(result.projectDir)
		try {
			await run(project, result.workId, root, result.workIds)
		} finally {
			project.close()
		}
	} finally {
		await host.shutdown()
		await rm(root, { force: true, recursive: true })
	}
}
async function checkImage(bytes: Buffer, i: number) {
	const { data, info } = await sharp(bytes)
		.removeAlpha()
		.raw()
		.toBuffer({ resolveWithObject: true })
	expect(info.width).toBe(i === total - 1 ? 1024 : 54)
	expect(bytes.length).toBeLessThanOrEqual(256 * 1024)
	const expected = rgb(i)
	for (const [channel, value] of expected.entries())
		expect(Math.abs(data[channel] - value)).toBeLessThanOrEqual(
			i === total - 1 ? 3 : 0,
		)
}

it('F3：真实 EPUB 混排的 17 张图按原序分页发到视觉请求，整页可一次判断，未见的下一页不能混入', async () => {
	await withBook(async (p, workId, root) => {
		const chapters = p.store.listChapters(workId)
		const expected = chapterSizes.flatMap((n, i) =>
			Array<string>(n).fill(chapters[i].chapterId),
		)
		const rows = illustrationSources(p, workId)
		expect(rows.map((r) => r.chapterId)).toEqual(expected)
		expect(rows.map((r) => r.illustrationId)).toEqual(
			expected.map((_, i) => id(i)),
		)
		const name = 'source_screen_illustrations'
		const h = crewHarness(root, 'record', new Map([[workId, p]]), {
			imageEngine: {
				async renderImage() {
					throw new Error('看原图不应生成图片')
				},
			},
			offlineTurn: (n) => {
				if (n === 1)
					return kernelSseTurn('核对原图。', [
						{ name, args: { action: 'list' } },
					])
				if (n === 2)
					return kernelSseTurn('核对本页。', [
						{
							name,
							args: {
								action: 'assign',
								illustrationId: id(0),
								category: 'location',
								note: '绿色',
							},
						},
						{
							name,
							args: {
								action: 'reject',
								illustrationId: id(2),
								category: 'other',
								note: '淘汰旧图',
							},
						},
						{
							name,
							args: {
								action: 'assign',
								illustrationId: id(8),
								category: 'character',
								note: '不应写入',
							},
						},
						{ name, args: { action: 'list', offset: 8 } },
					])
				if (n <= 3)
					return kernelSseTurn('继续看下一页。', [
						{ name, args: { action: 'list', offset: 8 * (n - 1) } },
					])
			},
		})
		try {
			await readyOutline(p, workId)
			await h.call('crew.start', { workId })
			await h.idle()
			// 本轮三页看完，还有图没下结论，再单独派一轮。
			expect(h.requests).toHaveLength(5)
			expect(h.requests[2]).toContain('尚未看到这张原图')
			for (const [page, body] of h.requests.slice(1, 4).entries()) {
				const messages = (
					JSON.parse(body) as {
						messages: {
							role: string
							content: string | { image_url?: { url: string } }[]
						}[]
					}
				).messages
				const urls = messages.flatMap((m) =>
					typeof m.content === 'string'
						? []
						: m.content.flatMap((b) => (b.image_url ? [b.image_url.url] : [])),
				)
				const count = Math.min(8, total - 8 * page)
				expect(urls.length).toBeGreaterThanOrEqual(count)
				const latest = urls.slice(-count)
				for (const [rank, url] of latest.entries()) {
					const i = page * 8 + rank
					expect(body).toContain(
						`附图 ${rank + 1}：illustrationId=${id(i)}，${chapters[0].volumeId} / ${expected[i]}`,
					)
					await checkImage(Buffer.from(url.split(',')[1], 'base64'), i)
				}
			}
			const choices = illustrationSources(p, workId)
			expect(
				choices
					.filter((i) => i.screenedBy)
					.map((i) => [i.illustrationId, i.keep, i.category]),
			).toEqual([
				[id(0), true, 'location'],
				[id(2), false, 'other'],
			])
			expect(choices[8]).toMatchObject({
				keep: true,
				category: '未分类',
				note: '',
			})
			expect(
				p.store
					.listProposals(workId)
					.filter((r) => r.actionKind.startsWith(name)),
			).toHaveLength(2)
		} finally {
			await h.shutdown()
		}
		const files = illustrationFiles(p, workId)
		const target = files.get(id(2))
		if (!target) throw new Error('找不到原图')
		p.close()
		await writeFile(join(p.root, target.cachePath), await png(4))
		using reopened = await DomainProject.open(p.root)
		const [kept, , replaced] = illustrationSources(reopened, workId)
		expect(kept).toMatchObject({ screenedBy: 'archivist', note: '绿色' })
		expect(replaced).toMatchObject({
			illustrationId: id(2),
			chapterId: expected[2],
			keep: true,
			category: '未分类',
			note: '',
		})
		expect(replaced.screenedBy).toBeUndefined()
		await importArchivistScreening(reopened, workId, chapters[0].volumeId)
		expect(illustrationSources(reopened, workId)[2]).toEqual(replaced)
	})
})
it('F3：旧项目、纯文本、未交付或已改变的图不能假筛；排除与合并仍按原段归属，用户核对优先', async () => {
	await withBook(async (p, workId, root) => {
		const h = crewHarness(root, 'record', new Map([[workId, p]]))
		try {
			await readyOutline(p, workId)
			await h.call('crew.start', { workId })
			await h.idle()
			const item = await h.item(workId)
			await h.call('crew.stop', { workId })
			const before = await h.call('workflow.outline.get', { workId })
			const [first, second, third, fourth] = before.chapters
			const old = illustrationSources(p, workId).map((row) => ({
				...row,
				screenedBy: 'archivist',
				category: 'character',
				note: '旧说明',
			}))
			p.database
				.prepare('UPDATE work SET illustration_choices=? WHERE work_id=?')
				.run(JSON.stringify(old), workId)
			expect(illustrationSources(p, workId).every((i) => !i.screenedBy)).toBe(
				true,
			)
			const tool = createSourceScreenIllustrationsTool({
				project: p,
				workId,
				sessionId: item.sessionId,
				volumeId: first.volumeId,
				role: 'archivist',
			})
			const list = (call: string, illustrationId: string) =>
				tool.execute(call, { action: 'list', illustrationId })
			const assign = (illustrationId: string, chapterId?: string) =>
				tool.execute('classify', {
					action: 'assign',
					illustrationId,
					chapterId,
					decision: 'reject',
					category: 'style',
					note: '这张图已淘汰',
				})
			tool.onModelInput?.(false, [])
			const text = await list('text', id(0))
			expect(text.content.some((b) => b.type === 'image')).toBe(false)
			expect((await assign(id(0))).details.errorMessage).toContain('不支持视觉')
			tool.onModelInput?.(true, [])
			const original = await list('original', id(10))
			tool.onModelInput?.(true, [
				{
					toolCallId: 'original',
					content: original.content.filter((b) => b.type === 'image'),
				},
			])
			expect((await assign(id(10))).details.errorMessage).toContain('尚未看到')
			tool.onModelInput?.(true, [])
			expect((await assign(id(10))).details.errorMessage).toContain('尚未看到')
			tool.onModelInput?.(true, [
				{
					toolCallId: 'original',
					content: original.content.filter((b) => b.type === 'text'),
				},
			])
			expect((await assign(id(10))).details.errorMessage).toContain('尚未看到')
			tool.onModelInput?.(true, [
				{ toolCallId: 'original', content: original.content },
			])
			expect(
				(await assign(id(10), first.chapterId)).details.errorMessage,
			).toContain('实际位置')
			await h.call(
				'session.proposal.resolve',
				bindDecision(item.decisionRef, {
					baseRevisions: before.baseRevisions,
					changes: [
						{ workId, kind: 'exclude', chapterIds: [first.chapterId] },
						{
							workId,
							kind: 'merge',
							chapterId: second.chapterId,
							nextChapterId: third.chapterId,
						},
					],
				}),
			)
			const current = illustrationFiles(p, workId)
			expect(current.size).toBe(total)
			expect(current.get(id(0))).toMatchObject({
				inOutline: false,
				source: { chapterId: first.chapterId },
			})
			expect(current.get(id(10))?.source.chapterId).toBe(second.chapterId)
			expect(current.get(id(16))?.source.chapterId).toBe(fourth.chapterId)
			expect((await assign(id(10))).details.errorMessage).toContain('归属')
			const merged = await list('merged', id(10))
			expect(merged.details.illustrations).toMatchObject([
				{ id: id(10), chapterId: second.chapterId, chapterTitle: second.title },
			])
			const image = merged.content.find((b) => b.type === 'image')
			if (!image) throw new Error('没有实际图片')
			await checkImage(Buffer.from(image.data, 'base64'), 10)
			tool.onModelInput?.(true, [
				{ toolCallId: 'merged', content: merged.content },
			])
			expect((await assign(id(10))).details.ok).toBe(true)
			const path = current.get(id(10))?.cachePath
			if (!path) throw new Error('找不到原图')
			const saved = await p.readFile(path)
			await p.writeFile(path, saved)
			expect(illustrationFiles(p, workId).get(id(10))?.source).toMatchObject({
				keep: false,
				screenedBy: 'archivist',
				note: '这张图已淘汰',
			})
			await p.writeFile(path, await png(2))
			const card = await h.call('canvas.get', { workId, kind: 'illustrations' })
			const excluded = card.illustrations?.find(
				(row) => row.illustrationId === id(0),
			)
			expect(excluded?.chapterTitle).toBe(first.title)
			if (!excluded?.cachePath) throw new Error('排除章节的插图无法预览')
			await checkImage(await readFile(join(h.cacheDir, excluded.cachePath)), 0)
			expect(
				card.illustrations?.find((row) => row.illustrationId === id(10)),
			).toMatchObject({
				chapterId: second.chapterId,
				keep: true,
				category: '未分类',
				note: '',
			})
			expect(
				(await list('changed', id(10))).details.illustrations?.[0].decision,
			).toBe('pending')
			expect((await assign(id(10))).details.errorMessage).toContain(
				'原图已变更',
			)
			await p.writeFile(path, Buffer.from('坏图'))
			const broken = await list('broken', id(10))
			expect(broken.content.some((b) => b.type === 'image')).toBe(false)
			expect(broken.details.illustrations?.[0].problem).toBeTruthy()
			await p.writeFile(path, saved)
			screenIllustrations(
				p,
				workId,
				illustrationSources(p, workId).map((r) => ({
					...r,
					category: '人工归档',
				})),
				'user',
			)
			await importArchivistScreening(p, workId, first.volumeId)
			expect((await assign(id(10))).details.ok).toBe(false)
			await p.writeFile(path, await png(2))
			expect(
				illustrationSources(p, workId).every(
					(i) => i.category === '人工归档' && i.screenedBy === 'user',
				),
			).toBe(true)
		} finally {
			await h.shutdown()
		}
	})
})

it('F3：文字模型收到明确待核对提示，不发图片，越权归类不保存', async () => {
	await withBook(async (p, workId, root) => {
		const name = 'source_screen_illustrations'
		const h = crewHarness(root, 'record', new Map([[workId, p]]), {
			offlineTurn: (n) => {
				if (n === 1)
					return kernelSseTurn('查询。', [{ name, args: { action: 'list' } }])
				if (n === 2)
					return kernelSseTurn('尝试归类。', [
						{
							name,
							args: {
								action: 'assign',
								illustrationId: id(0),
								category: 'character',
							},
						},
					])
			},
		})
		try {
			await readyOutline(p, workId)
			await h.call('crew.start', { workId })
			await h.idle()
			expect(h.requests).toHaveLength(3)
			expect(h.requests[1]).toContain('当前模型不支持视觉，未发送图片')
			expect(h.requests[2]).toContain(
				'当前模型不支持视觉，不能替创作者筛选原图',
			)
			expect(h.requests.join('')).not.toContain('data:image/')
			expect(
				illustrationSources(p, workId).every(
					(row) => row.keep && !row.screenedBy && !row.note,
				),
			).toBe(true)
			expect(
				p.store
					.listProposals(workId)
					.filter((r) => r.actionKind.startsWith(name)),
			).toHaveLength(0)
		} finally {
			await h.shutdown()
		}
	})
})
it('F3：多本合入时前卷坏图不占号，后卷不能覆盖上一卷原图或被串入清单', async () => {
	await withBook(async (p, _workId, _root, works) => {
		expect(works).toHaveLength(2)
		const first = illustrationFiles(p, works[0])
		const second = illustrationFiles(p, works[1])
		expect(first.size).toBe(total - 1)
		expect(second.size).toBe(total)
		expect(new Set([...first.keys(), ...second.keys()]).size).toBe(
			total * 2 - 1,
		)
		const tail = first.get(id(total - 2))
		const head = second.get(id(total - 1))
		if (!tail || !head) throw new Error('缺少跨卷边界原图')
		expect(tail.cachePath).not.toBe(head.cachePath)
		expect(await p.readFile(tail.cachePath)).toEqual(await png(total - 1, 1600))
		expect(await p.readFile(head.cachePath)).toEqual(await png(0))
	}, true)
})

it('看图认出的角色裁成立绘参考，彩图定画法；没核对或淘汰的图不参与', async () => {
	await withBook(async (p, workId) => {
		const { volumeId } = p.store.listChapters(workId)[0]
		await p.write(
			projectFiles.character({ level: 'volume', volumeId }, 'emilia'),
			{
				formatVersion,
				entries: [
					{
						id: 'emilia',
						name: '爱蜜莉雅',
						aliases: [],
						status: 'confirmed',
						major: true,
					},
				],
			},
		)
		const sent: { role: string; bytes: Buffer }[][] = []
		const tool = createArtPaintTool({
			project: p,
			workId,
			volumeId,
			sessionId: p.store.createSession({
				workId,
				role: 'painter',
				anchorKind: 'character',
				anchorId: 'emilia',
				origin: 'user',
				title: '立绘',
			}).sessionId,
			role: 'painter',
			imageEngine: {
				async renderImage({ references }) {
					sent.push([...references])
					throw new Error('只核对送出的参考图')
				},
			},
		})
		const paint = async () => {
			await tool.execute(`paint-${sent.length}`, {
				assetId: `emilia/look${sent.length}/neutral`,
				kind: 'character',
				subject: '爱蜜莉雅',
				pose: '站立',
				mood: '平静',
			})
			return sent.at(-1)
		}
		expect(await paint()).toEqual([])
		const box = { top: 100, left: 100, bottom: 600, right: 500 }
		const rows = illustrationSources(p, workId).map((row, i) => ({
			...row,
			keep: i !== 1,
			screenedBy: 'user' as const,
			category: i === 0 ? 'character' : 'cg',
			subjects: i < 2 ? [{ id: 'emilia', ...(i ? {} : { box }) }] : undefined,
		}))
		p.database
			.prepare('UPDATE work SET illustration_choices=? WHERE work_id=?')
			.run(JSON.stringify(rows), workId)
		const refs = await paint()
		expect(refs?.map((r) => r.role)).toEqual(['style', 'style', 'identity'])
		const { width, height } = await sharp(refs?.at(-1)?.bytes).metadata()
		// 54×38 的整图按框取一角，四边各放宽 2%。
		expect([width, height]).toEqual([24, 21])
	})
})
