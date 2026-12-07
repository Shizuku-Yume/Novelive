import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
	defaultWorkSettings,
	formatVersion,
	projectFiles,
	type Style,
} from '@novelive/format/model'
import { exportPackage, openPackage } from '@novelive/format/package/codec'
import sharp from 'sharp'
import { afterEach, expect, test, vi } from 'vitest'
import * as artModels from '../../packages/creator/src/pipeline/art/models'
import {
	type ArtContext,
	createArtContext,
	type RenderImage,
} from '../../packages/creator/src/pipeline/art/production'
import {
	adoptIllustrationStyle,
	bindLibraryStyle,
	colourIllustrations,
	fallbackStyle,
	textOnlyFallbackDescription,
} from '../../packages/creator/src/pipeline/art/style-binding'
import {
	chooseStyleSample,
	generateStyleSamples,
} from '../../packages/creator/src/pipeline/art/style-samples'
import { Project } from '../../packages/creator/src/project'
import { productionBible } from '../../packages/creator/src/project/production-worker'
import { registerCards } from '../../packages/creator/src/project/visual-workbench'
import { createCreatorRuntime } from '../../packages/creator/src/runtime'
import { importProject } from '../../packages/creator/src/share/project'
import { createStyleLibraryStore } from '../../packages/creator/src/style-library/store'
import { service } from '../fixtures/cassettes/m1b-art/fixture'
import { model as wireModel } from '../fixtures/cassettes/m2-chat/fixture'
import { kernelSse } from '../fixtures/kernel-sse'
import { createTestCipher } from '../fixtures/test-cipher'
import { writeProject } from '../fixtures/work-packages/series'

/**
 * 作品使用画风的单元测试（spec「画风怎么定」「How it is built · 作品使用画风」，
 * 验收 W6）：画风库绑定、来源顺序、local/ 不导出、导入工程兜底与画风样张。
 * 画风库走真 store（临时目录），出图渲染用注入的 ctx.render 假句柄，全程无网络。
 */

const workId = '00000000-0000-4000-8000-0000000000a1'
const volumeId = 'vol-a'

const roots: string[] = []
afterEach(async () => {
	vi.unstubAllGlobals()
	await Promise.all(
		roots.splice(0).map((root) => rm(root, { recursive: true, force: true })),
	)
})

async function tempRoot() {
	const root = await mkdtemp(join(tmpdir(), 'novelive-work-style-'))
	roots.push(root)
	return root
}

async function png(hex: string, width = 96, height = 96): Promise<Buffer> {
	const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}"><rect width="${width}" height="${height}" fill="${hex}"/></svg>`
	return sharp(Buffer.from(svg)).png().toBuffer()
}

function networkForbidden() {
	vi.stubGlobal(
		'fetch',
		vi.fn(async () => {
			throw new Error('Network forbidden')
		}),
	)
}

/** 文本模型连接的离线占位：样张出图只走注入的 render，文本连接不被调用。 */
function textConnection(model: string) {
	return {
		baseUrl: 'https://relay.invalid/v1',
		apiKey: 'offline-placeholder',
		model,
		contextWindow: 12_000,
		maxOutputTokens: 4096,
		format: 'openai-completions' as const,
		compat: 'auto' as const,
	}
}

function imageConfig() {
	return {
		baseUrl: 'https://relay.invalid/v1',
		apiKey: 'offline-placeholder',
		model: 'offline-image',
		concurrency: 1,
		retries: 0,
		quality: 'low' as const,
		nativeMaxEdge: 1536 as const,
		postProcess: 'off' as const,
		upscaleTier: 'anime' as const,
	}
}

function artContext(project: Project): ArtContext {
	networkForbidden()
	return createArtContext(project, {
		image: imageConfig(),
		main: textConnection('offline-main'),
		fast: textConnection('offline-fast'),
	})
}

const seriesSeed = {
	formatVersion: 1 as const,
	seriesId: 'series',
	title: 'The Binding Series',
	volumeIds: [volumeId],
}

async function createProject(root: string): Promise<Project> {
	return Project.create(join(root, 'project'), seriesSeed)
}

type SeedInput = {
	userDescription?: string
	generatedDescription?: string
	referenceMode?: 'samples' | 'originals'
	version?: number
	originals?: {
		fileName: string
		color?: 'color' | 'mono'
		assetType?: 'sprite' | 'scene' | 'cg'
		tags?: { gender?: 'male' | 'female'; age?: 'teen' | 'adult' }
		bytes: Uint8Array
	}[]
	samples?: {
		id: string
		status: 'confirmed' | 'pending' | 'discarded'
		assetType?: 'sprite' | 'scene' | 'cg'
		tags?: { gender?: 'male' | 'female'; age?: 'teen' | 'adult' }
		color?: 'color' | 'mono'
		bytes: Uint8Array
	}[]
}

/** 种一个带原图/样本条目的画风库画风，返回 store 与 styleId。 */
async function seedStyle(input: SeedInput) {
	const root = await tempRoot()
	const stylesDir = join(root, 'styles')
	const store = createStyleLibraryStore(stylesDir)
	const created = await store.create({
		name: '柚子社画风',
		userDescription: input.userDescription,
	})
	for (const original of input.originals ?? []) {
		await store.addReference(created.id, {
			fileName: original.fileName,
			bytes: original.bytes,
		})
	}
	await store.update(created.id, (draft) => {
		if (input.generatedDescription !== undefined)
			draft.generatedDescription = input.generatedDescription
		if (input.referenceMode) draft.referenceMode = input.referenceMode
		if (input.version !== undefined) draft.version = input.version
		for (const [index, original] of (input.originals ?? []).entries()) {
			const reference = draft.references[index]
			if (!reference) throw new Error('original reference missing')
			if (original.color) reference.color = original.color
			if (original.assetType) reference.assetType = original.assetType
			if (original.tags) reference.tags = original.tags
		}
		for (const sample of input.samples ?? []) {
			draft.references.push({
				id: sample.id,
				file: `samples/${sample.id}.webp`,
				assetType: sample.assetType ?? 'sprite',
				...(sample.tags ? { tags: sample.tags } : {}),
				color: sample.color ?? 'color',
				origin: 'sample',
				classificationEdited: false,
				sampleStatus: sample.status,
			})
		}
	})
	for (const sample of input.samples ?? []) {
		const directory = join(stylesDir, created.id, 'samples')
		await mkdir(directory, { recursive: true })
		await writeFile(join(directory, `${sample.id}.webp`), sample.bytes)
	}
	return {
		store,
		stylesDir,
		styleId: created.id,
		record: await store.get(created.id),
	}
}

function styleEntryShape(entry: Style) {
	return {
		description: entry.description,
		source: entry.source,
		noReferenceImage: entry.noReferenceImage ?? null,
		references: (entry.references ?? []).map((reference) => ({
			path: reference.path,
			assetType: reference.assetType ?? null,
			origin: reference.origin ?? null,
			tags: reference.tags ?? null,
		})),
	}
}

// --- 1. bindLibraryStyle：samples 模式 ----------------------------------------

test('bindLibraryStyle copies confirmed samples into assets/style and records the library source', async () => {
	const sampleA = await png('#a03030')
	const sampleB = await png('#30a030')
	const root = await tempRoot()
	using project = await createProject(root)
	const seeded = await seedStyle({
		userDescription: '颜色要鲜艳',
		generatedDescription: '线条：细线\n上色：赛璐璐',
		version: 3,
		originals: [{ fileName: 'original.png', bytes: await png('#909090') }],
		samples: [
			{
				id: 'confirmeda1',
				status: 'confirmed',
				assetType: 'scene',
				tags: { gender: 'female', age: 'teen' },
				bytes: sampleA,
			},
			{ id: 'confirmedb2', status: 'confirmed', bytes: sampleB },
			{ id: 'pendingc3', status: 'pending', bytes: await png('#333') },
			{ id: 'discarded4', status: 'discarded', bytes: await png('#444') },
			{
				id: 'monosamp55',
				status: 'confirmed',
				color: 'mono',
				bytes: await png('#555'),
			},
		],
	})

	const style = await bindLibraryStyle(
		artContext(project),
		seeded.store,
		seeded.stylesDir,
		seeded.styleId,
	)

	// 生效描述：用户写的优先，生成段拼在后面。
	expect(style.description).toBe('颜色要鲜艳\n线条：细线\n上色：赛璐璐')
	// 来源记录画风库 id 与复制时的版本。
	expect(style.source).toEqual({
		kind: 'library',
		styleId: seeded.styleId,
		version: 3,
	})
	expect(style.noReferenceImage).toBeUndefined()
	// 只有已确认样本进 references：未确认、弃用、黑白样本与原图全部排除。
	expect(style.references?.map((reference) => reference.path)).toEqual([
		'assets/style/confirmeda1.webp',
		'assets/style/confirmedb2.webp',
	])
	expect(style.references?.[0]).toMatchObject({
		assetType: 'scene',
		origin: 'sample',
		tags: { gender: 'female', age: 'teen' },
	})
	expect(style.references?.[1].assetType).toBe('sprite')
	expect(style.references?.[1].tags).toBeUndefined()
	// 样本字节以无损 webp 落盘，原图目录不进工程。
	const bytes = await project.readFile('assets/style/confirmeda1.webp')
	expect((await sharp(bytes).metadata()).format).toBe('webp')
	// 无损 webp 保留全部像素：比较 RGB 裸像素而不是编码字节（png 重编码
	// 字节必然不同，原始 png 带全不透明 alpha 通道会被 webp 丢掉）。
	const pixelOf = async (input: Buffer) =>
		sharp(input).removeAlpha().raw().toBuffer()
	expect((await pixelOf(bytes)).equals(await pixelOf(sampleA))).toBe(true)
	await expect(project.statFile('assets/style/local')).rejects.toMatchObject({
		code: 'ENOENT',
	})
	// bible/style.json 落盘内容与返回值一致（重读校验持久化）。
	const stored = await project.read(projectFiles.style({ level: 'series' }))
	const entry = stored.entries.find((item) => item.id === 'style')
	expect(entry).toBeDefined()
	expect(entry && styleEntryShape(entry)).toEqual(styleEntryShape(style))
})

// --- 2. originals 模式：原图只进 local/、样本随包导出 --------------------------

// originals 模式的工程导出需要一个真实存在的卷/作品——空工程的 series
// 导出找不到任何作品，exportPackage 会以 invalid_selection 诚实失败。

test('originals mode lands originals under assets/style/local and exports the confirmed samples but no local entry', async () => {
	const root = await tempRoot()
	using project = await createProject(root)
	const originalBytes = await png('#c06060')
	const sampleBytes = await png('#111111')
	const seeded = await seedStyle({
		userDescription: '原图模式',
		referenceMode: 'originals',
		version: 1,
		originals: [{ fileName: 'upload.png', bytes: originalBytes }],
		samples: [
			{ id: 'samplex111', status: 'confirmed', bytes: sampleBytes },
			{ id: 'pendingy22', status: 'pending', bytes: await png('#222222') },
		],
	})
	const originalRefId = seeded.record.references[0].id

	const style = await bindLibraryStyle(
		artContext(project),
		seeded.store,
		seeded.stylesDir,
		seeded.styleId,
	)

	// references 前半指向 local/ 下的原图，后半是已确认样本
	// （spec「作品包导入后没有原图就用样本和描述」）：未确认样本不进。
	expect(style.references).toHaveLength(2)
	expect(style.references?.[0].path).toBe(
		`assets/style/local/${originalRefId}.png`,
	)
	expect(style.references?.[0].origin).toBe('original')
	expect(style.references?.[1].path).toBe('assets/style/samplex111.webp')
	expect(style.references?.[1].origin).toBe('sample')
	// 原图按原字节复制，不改编码。
	expect(
		(await project.readFile(`assets/style/local/${originalRefId}.png`)).equals(
			originalBytes,
		),
	).toBe(true)
	// 样本副本转无损 webp 落在 assets/style/ 顶层（随包导出）；
	// 未确认样本不进工程。
	const copiedSample = await project.readFile('assets/style/samplex111.webp')
	expect((await sharp(copiedSample).metadata()).format).toBe('webp')
	const pixelOf = async (input: Buffer) =>
		sharp(input).removeAlpha().raw().toBuffer()
	expect((await pixelOf(copiedSample)).equals(await pixelOf(sampleBytes))).toBe(
		true,
	)
	await expect(
		project.statFile('assets/style/pendingy22.webp'),
	).rejects.toMatchObject({ code: 'ENOENT' })
	// 样本只进 assets/style/ 顶层：local/ 里没有任何样本副本。
	await expect(
		project.statFile('assets/style/local/samplex111.webp'),
	).rejects.toMatchObject({ code: 'ENOENT' })
	await seedWork(project)

	// originals 模式的工程导出：包内没有 local/ 条目、带着样本文件。
	// exportPackage 只收 schema 内的 content 路径，原图是 .png 本来不在
	// content 清单里——种一张 webp 原图才能证明跳过规则真的拦住文件，
	// 而不是靠扩展名碰巧不导出。
	const webpOriginal = await sharp(await png('#d07070'))
		.webp({ lossless: true })
		.toBuffer()
	await project.writeFile('assets/style/local/hidden.webp', webpOriginal)
	const destination = join(root, 'out.novelive')
	await exportPackage({
		projectRoot: project.root,
		destination,
		scope: { level: 'series' },
	})
	{
		using archive = await openPackage(destination)
		const entries = [...archive.entries()]
		expect(entries.some((path) => path.includes('/local/'))).toBe(false)
		expect(entries.some((path) => path.endsWith('hidden.webp'))).toBe(false)
		expect(entries).toContain('assets/style/samplex111.webp')
	}
})

// --- 3. productionBible 的画风来源顺序 -----------------------------------------

async function writeCharacterFile(
	project: Project,
	entries: object[],
	scope: Parameters<typeof projectFiles.character>[0] = { level: 'series' },
) {
	await project.write(projectFiles.character(scope, 'cast'), {
		formatVersion,
		entries: entries as never,
	})
}

function majorCharacter(id: string, firstSeenChapter: string) {
	return {
		id,
		name: `角色${id}`,
		aliases: [],
		status: 'confirmed',
		firstSeenChapter,
		major: true,
		appearance: { description: `${id}的外形` },
		costumes: [{ id: 'default', description: '便服' }],
	}
}

async function seedWork(project: Project) {
	await project.write(projectFiles.volume(volumeId), {
		formatVersion,
		volumeId,
		title: '第一卷',
		workIds: [workId],
	})
	await project.write(projectFiles.work(volumeId, workId), {
		formatVersion,
		workId,
		title: '第一话',
		chapterIds: ['ch-1'],
		version: 0,
		minReaderVersion: 1,
		appVersion: '0.1.0',
		language: 'zh',
		settings: defaultWorkSettings(),
	})
	// chapterIds 引用的章节文件必须真实存在：导出逐个读取章节文档，
	// 缺文件的工程会被 exportPackage 按损坏工程诚实拒绝。
	await project.write(
		projectFiles.chapter({ volumeId, workId, chapterId: 'ch-1' }),
		{
			formatVersion,
			chapterId: 'ch-1',
			title: '第一章',
			sceneIds: [],
			paragraphIds: [],
			cg: [],
		},
	)
}

test('productionBible falls back to the flagged text-only style when nothing else exists', async () => {
	const root = await tempRoot()
	using project = await createProject(root)
	await seedWork(project)

	const { art } = await productionBible(project, volumeId, workId)
	// 纯文字兜底：固定句保留，但条目诚实标记「没有参考图」与来源 none——
	// 旧路径返回的是没有任何标记的固定句，工作台无法据此提示。
	expect(art.style.description).toBe(textOnlyFallbackDescription)
	expect(art.style.noReferenceImage).toBe(true)
	expect(art.style.source).toEqual({ kind: 'none' })
	expect(art.style.references).toBeUndefined()
	// 与未标记的旧形状结构不同：key 集合里必须能区分出这两个字段。
	expect(Object.keys(art.style)).toContain('noReferenceImage')
	expect(Object.keys(art.style)).toContain('source')
	expect(Object.keys(fallbackStyle())).toEqual(
		expect.arrayContaining(['noReferenceImage', 'source']),
	)
})

test('productionBible prefers colour illustrations over the text-only fallback and drops mono ones', async () => {
	const root = await tempRoot()
	using project = await createProject(root)
	await seedWork(project)

	// 原作彩色插图（来源顺序第 2 档）：没有画风库绑定时接管画风。
	// 黑白插图只作人物参考，不进画风参考（colourIllustrations 过滤）。
	const illustrations = [
		{ id: 'colour1', cachePath: 'assets/colour1.png', colorMode: 'color' },
		{ id: 'mono1', cachePath: 'assets/mono1.png', colorMode: 'mono' },
	]
	expect(colourIllustrations(illustrations).map(({ id }) => id)).toEqual([
		'colour1',
	])
	await project.writeFile('assets/colour1.png', await png('#3a7bd5'))
	const style = await adoptIllustrationStyle(
		project,
		{ level: 'series' },
		{ level: 'series' },
		colourIllustrations(illustrations),
		'原作氛围',
	)
	expect(style.source).toEqual({ kind: 'illustration' })
	expect(style.references?.map((reference) => reference.path)).toEqual([
		'assets/style/illustration-colour1.webp',
	])
	const illustrationPath = style.references?.[0]?.path ?? ''
	expect(
		(await sharp(await project.readFile(illustrationPath)).metadata()).format,
	).toBe('webp')

	const { art } = await productionBible(project, volumeId, workId)
	expect(art.style.source).toEqual({ kind: 'illustration' })
	expect(art.style.noReferenceImage).toBeUndefined()
	expect(art.style.description).toBe('原作氛围')
	expect(art.style.references).toHaveLength(1)
	// 解析侧读到的参考图真实存在，出图不会被 ENOENT 打断。
	const resolvedPath = art.style.references?.[0]?.path ?? ''
	await expect(project.statFile(resolvedPath)).resolves.toBeDefined()
})

test('productionBible prefers a confirmed library style over illustration candidates and series-approved precedence still holds', async () => {
	const root = await tempRoot()
	using project = await createProject(root)
	await seedWork(project)
	const seeded = await seedStyle({
		userDescription: '库画风',
		version: 2,
		samples: [
			{
				id: 'libsample1',
				status: 'confirmed',
				bytes: await png('#e02020'),
			},
		],
	})
	const bound = await bindLibraryStyle(
		artContext(project),
		seeded.store,
		seeded.stylesDir,
		seeded.styleId,
	)
	// 来源顺序第 1 档盖过第 2 档：同一系列级 style.json 里一条已定稿的
	// 画风库条目（带参考图）与一条原作彩图候选并存时，决议拿走参考图的
	// confirmed 条目——第 2 档只在创作者没有指定画风库画风时接手。
	await project.write(projectFiles.style({ level: 'series' }), {
		formatVersion,
		entries: [
			{ ...bound, status: 'confirmed' as const },
			{
				id: 'style-illustration',
				status: 'candidate' as const,
				description: '原作彩图候选',
				source: { kind: 'illustration' as const },
				references: [
					{
						path: 'assets/style/illustration-colour1.webp',
						description: '原作插图',
					},
				],
			},
		],
	})
	const { art } = await productionBible(project, volumeId, workId)
	expect(art.style.id).toBe('style')
	expect(art.style.source?.kind).toBe('library')
	expect(art.style.description).toBe('库画风')
	expect(art.style.references).toHaveLength(1)

	// 系列级已确认画风的优先级保持（spec「工作台状态」前的既有规则）：
	// work 级再放一条候选，系列级 approved 条目仍然赢。
	const workScope = { level: 'work' as const, volumeId, workId }
	await project.write(projectFiles.style(workScope), {
		formatVersion,
		entries: [
			{
				id: 'style',
				status: 'candidate' as const,
				description: '作品级候选',
				source: { kind: 'illustration' as const },
			},
		],
	})
	const again = await productionBible(project, volumeId, workId)
	expect(again.art.style.source?.kind).toBe('library')
	expect(again.art.style.description).toBe('库画风')
	// work 级候选被覆盖后，work 自己的 confirmed 条目（无参考图）也不抢：
	// approved 要求 references 非空，纯文字条目永远不抢先。
	await project.write(projectFiles.style(workScope), {
		formatVersion,
		entries: [
			{
				id: 'style',
				status: 'confirmed' as const,
				description: '作品级纯文字',
				source: { kind: 'none' as const },
				noReferenceImage: true,
			},
		],
	})
	const stillSeries = await productionBible(project, volumeId, workId)
	expect(stillSeries.art.style.source?.kind).toBe('library')
})

// --- 4. 空参考列表 ⇒ noReferenceImage ------------------------------------------

test('binding a library style without usable references still flags noReferenceImage', async () => {
	const root = await tempRoot()
	using project = await createProject(root)
	const seeded = await seedStyle({
		userDescription: '还没确认样本',
		// 库里只有未确认样本与黑白原图——没有一张可作画风参考。
		originals: [
			{ fileName: 'ink.png', color: 'mono', bytes: await png('#000000') },
		],
		samples: [
			{ id: 'pendings99', status: 'pending', bytes: await png('#777777') },
		],
	})

	const style = await bindLibraryStyle(
		artContext(project),
		seeded.store,
		seeded.stylesDir,
		seeded.styleId,
	)
	expect(style.references).toBeUndefined()
	expect(style.noReferenceImage).toBe(true)
	// 描述与来源照样记录：作品按「没有参考图」分支继续出图。
	expect(style.description).toBe('还没确认样本')
	expect(style.source?.kind).toBe('library')
	await expect(
		project.statFile('assets/style/pendings99.webp'),
	).rejects.toMatchObject({ code: 'ENOENT' })
})

// --- 5. 包导入：悬空引用被丢弃，作品靠描述与样本继续 ----------------------------

test('imported package drops references to missing local files and the work goes on with description and samples', async () => {
	const root = await tempRoot()
	const source = join(root, 'source-project')
	await writeProject(source)
	// 原图只在 local/（导出即丢）、样本正常随包。样本用真实 webp：
	// 导入工程要能拿它继续出图，validateStyleReferences 只收可读图片。
	await mkdir(join(source, 'assets/style/local'), { recursive: true })
	await writeFile(join(source, 'assets/style/local/ref-original.png'), 'x')
	const sampleImage = await sharp(await png('#5a8fc1'))
		.webp({ lossless: true })
		.toBuffer()
	await writeFile(
		join(source, 'assets/style/confirmed-sample.webp'),
		sampleImage,
	)
	await mkdir(join(source, 'bible'), { recursive: true })
	await writeFile(
		join(source, 'bible/style.json'),
		JSON.stringify({
			formatVersion: 1,
			entries: [
				{
					id: 'style',
					status: 'confirmed',
					description: '线条干净，上色鲜艳',
					source: { kind: 'library', styleId: 'lib-style-1', version: 2 },
					references: [
						{
							path: 'assets/style/local/ref-original.png',
							description: '原图',
							origin: 'original',
						},
						{
							path: 'assets/style/confirmed-sample.webp',
							description: '样本',
							assetType: 'sprite',
							origin: 'sample',
						},
					],
				},
			],
		}),
	)
	const destination = join(root, 'pkg.novelive')
	await exportPackage({
		projectRoot: source,
		destination,
		scope: { level: 'series' },
	})

	using archive = await openPackage(destination)
	const parent = join(root, 'library')
	const dataDir = join(root, 'user-data')
	await mkdir(parent, { recursive: true })
	const { projectRoot } = await importProject(archive, parent, dataDir)

	// 导入工程：悬空的原图引用被 scrub 掉，样本引用与描述保留。
	using project = await Project.open(projectRoot)
	const document = await project.read(projectFiles.style({ level: 'series' }))
	expect(document.entries).toHaveLength(1)
	const [entry] = document.entries
	expect(entry.description).toBe('线条干净，上色鲜艳')
	expect(entry.references).toEqual([
		{
			path: 'assets/style/confirmed-sample.webp',
			description: '样本',
			assetType: 'sprite',
			origin: 'sample',
		},
	])
	// local/ 目录根本不存在于导入工程。
	const localExists = await stat(join(projectRoot, 'assets/style/local')).then(
		() => true,
		() => false,
	)
	expect(localExists).toBe(false)
	// 样本文件本体落地，出图读得到。
	expect(
		(
			await readFile(join(projectRoot, 'assets/style/confirmed-sample.webp'))
		).equals(sampleImage),
	).toBe(true)
	// 「导入后没有原图就用样本和描述继续出图」（W6）：productionBible
	// 走完整条解析管道（含逐张校验），样本引用存活、描述在——
	// 出图请求拿得到真实参考图，不会退化回纯文字兜底。
	const volumeIds = (await project.read(projectFiles.series)).volumeIds
	const volume = await project.read(projectFiles.volume(volumeIds[0]))
	const { art } = await productionBible(
		project,
		volumeIds[0],
		volume.workIds[0],
	)
	expect(art.style.description).toBe('线条干净，上色鲜艳')
	expect(art.style.references).toHaveLength(1)
	expect(art.style.references?.[0]?.path).toBe(
		'assets/style/confirmed-sample.webp',
	)
	expect(art.style.noReferenceImage).toBeUndefined()
})

type KernelBody = {
	tools?: { function?: { name?: string } }[]
}

function spriteKernelFetch() {
	return vi.fn<typeof globalThis.fetch>(async (input, init) => {
		const body = (await new Request(input, init).json()) as KernelBody
		const tools = (body.tools ?? [])
			.map((tool) => tool.function?.name)
			.filter((name): name is string => typeof name === 'string')
		if (tools.includes('submit_image_slots'))
			return kernelSse('submit_image_slots', {
				subject: 'Ada 站在画面中央。',
				pose: '自然站立。',
				camera: '半身。',
				lighting: '柔光。',
				mood: '平静。',
			})
		if (tools.includes('submit_visual_audit'))
			return kernelSse('submit_visual_audit', {
				identity: 1,
				anchors: 1,
				description: 1,
				style: 1,
				artifacts: 1,
				styleItems: {
					lineWeight: { pass: true, reason: '线条粗细与参考一致。' },
					skin: { pass: true, reason: '肤色与参考一致。' },
					shadowDepth: { pass: true, reason: '暗部深浅与参考一致。' },
					fragmentTexture: { pass: true, reason: '没有参考之外的碎纹理。' },
				},
				failedChecks: [],
				feedback: '',
			})
		throw new Error(`Unexpected kernel request: ${tools.join(',')}`)
	})
}

async function spritePicture(width: number, height: number, hex: string) {
	const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}">
	<rect x="${width / 3}" y="${height / 8}" width="${width / 3}" height="${(height * 7) / 8}" fill="${hex}"/>
	</svg>`
	return sharp(Buffer.from(svg)).png().toBuffer()
}

test('originals-mode library style round-trips with includeSource on: drops uploaded originals, keeps confirmed samples, and draws sprites with sample + style description', async () => {
	const root = await tempRoot()
	const source = join(root, 'source-project')
	using project = await Project.create(source, seriesSeed)
	await seedWork(project)
	await writeCharacterFile(project, [
		{
			...majorCharacter('ada', 'ch-1'),
			figure: { gender: 'female', age: 'teen' },
		},
	])

	const originalBytes = await png('#c06060')
	const sampleBytes = await png('#2a6fb8')
	const wizardUploadBytes = await png('#d94040')
	const epubIllustrationBytes = await png('#208060')
	const seeded = await seedStyle({
		userDescription: '厚涂笔触，色彩明快',
		generatedDescription: '线条：干净\n阴影：硬边',
		referenceMode: 'originals',
		version: 2,
		originals: [
			{
				fileName: 'upload.png',
				assetType: 'sprite',
				tags: { gender: 'female', age: 'teen' },
				bytes: originalBytes,
			},
		],
		samples: [
			{
				id: 'w6roundtrip1',
				status: 'confirmed',
				assetType: 'sprite',
				tags: { gender: 'female', age: 'teen' },
				bytes: sampleBytes,
			},
		],
	})
	const originalRefId = seeded.record.references[0].id

	await bindLibraryStyle(
		artContext(project),
		seeded.store,
		seeded.stylesDir,
		seeded.styleId,
	)
	await expect(
		project.statFile(`assets/style/local/${originalRefId}.png`),
	).resolves.toBeDefined()
	await expect(
		project.statFile('assets/style/w6roundtrip1.webp'),
	).resolves.toBeDefined()

	// 模拟导入向导「视觉想法」上传的参考图，以及包含原文时的原作正文与 EPUB 插图。
	await project.writeFile('source/original.txt', '第一章\n窗外在下雨。')
	await project.writeFile('source/images/epub-01.png', epubIllustrationBytes)
	await project.writeFile('source/references/visual-01.png', wizardUploadBytes)

	const destination = join(root, 'roundtrip.novelive')
	await exportPackage({
		projectRoot: project.root,
		destination,
		scope: { level: 'series' },
		includeSource: true,
	})

	using archive = await openPackage(destination)
	const archiveEntries = [...archive.entries()]
	// 任何导出选项下（含勾选「包含原文」）都不能带走上传原图：
	// 既没有 assets/style/local/*，也没有向导上传的 source/references/*。
	expect(
		archiveEntries.some((entry) => entry.startsWith('assets/style/local/')),
	).toBe(false)
	expect(
		archiveEntries.some((entry) => entry.startsWith('source/references/')),
	).toBe(false)
	// 已确认样本随包导出；勾选「包含原文」时原作与 EPUB 插图仍按既有规则导出。
	expect(archiveEntries).toContain('assets/style/w6roundtrip1.webp')
	expect(archiveEntries).toContain('source/original.txt')
	expect(archiveEntries).toContain('source/images/epub-01.png')

	const parent = join(root, 'imported-library')
	const dataDir = join(root, 'user-data')
	await mkdir(parent, { recursive: true })
	const { projectRoot } = await importProject(archive, parent, dataDir)
	using imported = await Project.open(projectRoot)

	const localExists = await stat(join(projectRoot, 'assets/style/local')).then(
		() => true,
		() => false,
	)
	expect(localExists).toBe(false)
	const visualUploadExists = await stat(
		join(projectRoot, 'source/references/visual-01.png'),
	).then(
		() => true,
		() => false,
	)
	expect(visualUploadExists).toBe(false)

	const importedSeries = await imported.read(projectFiles.series)
	const importedVolumeId = importedSeries.volumeIds[0]
	const importedVolume = await imported.read(
		projectFiles.volume(importedVolumeId),
	)
	const importedWorkId = importedVolume.workIds[0]
	const { art: artBible } = await productionBible(
		imported,
		importedVolumeId,
		importedWorkId,
	)
	expect(artBible.style.description).toBe(
		'厚涂笔触，色彩明快\n线条：干净\n阴影：硬边',
	)
	expect(artBible.style.references?.map((reference) => reference.path)).toEqual(
		['assets/style/w6roundtrip1.webp'],
	)

	const render = vi
		.fn<RenderImage>()
		.mockImplementation(async (_prompt, _refs, { width, height }) => ({
			bytes: await spritePicture(width, height, '#456def'),
		}))
	const renderer = vi.spyOn(artModels, 'imageRenderer').mockReturnValue(render)
	try {
		const art = service(
			imported,
			{
				directory: 'tests/fixtures/cassettes/m1b-art',
				mode: 'replay',
				fetch: spriteKernelFetch(),
			},
			undefined,
			undefined,
			undefined,
			0,
			1,
		)
		const [job] = await art.register(
			[
				{
					id: 'ada/default/neutral',
					kind: 'character',
					description: 'Ada 常服立绘',
				},
			],
			artBible,
		)
		expect(await art.draw(job, artBible)).toEqual({ status: 'drawn' })

		expect(render).toHaveBeenCalledTimes(1)
		const [prompt, refs] = render.mock.calls[0]
		expect(refs).toHaveLength(1)
		const expectedSamplePng = await sharp(
			await imported.readFile('assets/style/w6roundtrip1.webp'),
		)
			.png()
			.toBuffer()
		expect(refs[0].equals(expectedSamplePng)).toBe(true)
		expect(prompt).toContain('Image 1 is a style reference only.')
		expect(prompt).toContain('厚涂笔触，色彩明快')
		expect(prompt).toContain('线条：干净\n阴影：硬边')
	} finally {
		renderer.mockRestore()
	}
}, 30_000)

test('productionBible validates references per file and keeps drawing with what survives', async () => {
	const root = await tempRoot()
	using project = await createProject(root)
	await seedWork(project)
	// 手工构造：一条指向缺失文件的引用 + 一条指向真实图片的引用。
	await project.writeFile('assets/style/real.webp', await png('#22aa88'))
	await project.write(projectFiles.style({ level: 'series' }), {
		formatVersion,
		entries: [
			{
				id: 'style',
				status: 'confirmed' as const,
				description: '混合引用',
				source: { kind: 'library' as const, styleId: 'lib', version: 1 },
				references: [
					{ path: 'assets/style/local/gone.png', description: '丢失的原图' },
					{ path: 'assets/style/real.webp', description: '还在的样本' },
				],
			},
		],
	})
	const warnings: unknown[] = []
	const warn = vi
		.spyOn(console, 'warn')
		.mockImplementation((...args: unknown[]) => {
			warnings.push(args)
		})
	try {
		const { art } = await productionBible(project, volumeId, workId)
		// 丢失文件的引用被逐张过滤，真实图片引用保留——出图不会 ENOENT。
		expect(art.style.references).toEqual([
			{ path: 'assets/style/real.webp', description: '还在的样本' },
		])
		expect(warnings.length).toBeGreaterThan(0)
	} finally {
		warn.mockRestore()
	}
})

// --- 6. 画风样张 ----------------------------------------------------------------

test('generateStyleSamples draws up to the requested count from first-volume main characters and refuses when references exist', async () => {
	const root = await tempRoot()
	using project = await createProject(root)
	await writeCharacterFile(project, [
		majorCharacter('ada', 'ch-1'),
		majorCharacter('bob', 'ch-1'),
		{ ...majorCharacter('cleo', 'ch-1'), major: false }, // 非主要角色不画
		majorCharacter('dora', 'ch-9'), // 非第一卷章节不画
	])
	// 纯文字兜底条目是样张的起点（没有任何参考图）。
	await project.write(projectFiles.style({ level: 'series' }), {
		formatVersion,
		entries: [fallbackStyle()],
	})

	const renders: { prompt: string; refs: number; transparent: boolean }[] = []
	const ctx = artContext(project)
	ctx.render = async (prompt, refs, _size, transparent) => {
		renders.push({ prompt, refs: refs.length, transparent })
		return { bytes: await png('#4a6fa5', 64, 96) }
	}
	const progress: { imagesDone: number; imagesTotal: number }[] = []
	const samples = await generateStyleSamples(
		ctx,
		// 请求 3 张，但第一卷主要角色只有 ada/bob 两名——
		// 「最多画到请求张数」：实际张数不超过主要角色数。
		{ firstVolumeChapters: ['ch-1'], count: 3 },
		(update) =>
			progress.push({
				imagesDone: update.imagesDone,
				imagesTotal: update.imagesTotal,
			}),
	)

	// 取第一卷主要角色、按设定集顺序、不超过请求张数：ada、bob 各一张。
	expect(samples).toHaveLength(2)
	expect(samples.map((sample) => sample.characterId)).toEqual(['ada', 'bob'])
	expect(samples.map((sample) => sample.characterName)).toEqual([
		'角色ada',
		'角色bob',
	])
	// 渲染零参考图（样张存在的意义就是没有参考）、透明底立绘。
	expect(renders).toHaveLength(2)
	for (const render of renders) {
		expect(render.refs).toBe(0)
		expect(render.transparent).toBe(true)
		// 提示词带角色名与画风描述——与生产线同一 compileImagePrompt 通道。
		expect(render.prompt).toContain(textOnlyFallbackDescription)
	}
	expect(renders[0].prompt).toContain('角色ada')
	expect(renders[1].prompt).toContain('角色bob')
	// 进度报告推进到完成。
	expect(progress.at(-1)).toEqual({ imagesDone: 2, imagesTotal: 2 })
	// 样张落在 assets/style/samples/ 下且是真实 webp。
	for (const sample of samples) {
		expect(sample.path).toMatch(/^assets\/style\/samples\/[0-9a-f]{12}\.webp$/)
		const metadata = await sharp(await project.readFile(sample.path)).metadata()
		expect(metadata.format).toBe('webp')
	}

	// 已有画风参考的作品拒绝生成样张——样张只是没有参考时的补救。
	await project.write(projectFiles.style({ level: 'series' }), {
		formatVersion,
		entries: [
			{
				...fallbackStyle(),
				references: [
					{ path: 'assets/style/samples/existing.webp', description: '已有' },
				],
			},
		],
	})
	await expect(
		generateStyleSamples(ctx, { firstVolumeChapters: ['ch-1'], count: 1 }),
	).rejects.toThrow('已有画风参考')
})

test('chooseStyleSample writes the chosen sample as the style reference and deletes the other candidates', async () => {
	const root = await tempRoot()
	using project = await createProject(root)
	await writeCharacterFile(project, [
		{
			...majorCharacter('ada', 'ch-1'),
			figure: { gender: 'female', age: 'teen' },
		},
		majorCharacter('bob', 'ch-1'),
	])
	await project.write(projectFiles.style({ level: 'series' }), {
		formatVersion,
		entries: [fallbackStyle()],
	})
	const ctx = artContext(project)
	ctx.render = async () => ({ bytes: await png('#778899', 64, 96) })
	const samples = await generateStyleSamples(ctx, {
		firstVolumeChapters: ['ch-1'],
		count: 2,
	})
	expect(samples).toHaveLength(2)
	const [chosen, dropped] = samples

	const style = await chooseStyleSample(project, chosen)

	// 选中的样张写成本作画风参考：assetType sprite、origin sample、
	// tags 取角色 figure；来源记 sample，「没有参考图」标记被移除。
	expect(style.source).toEqual({ kind: 'sample' })
	expect(style.noReferenceImage).toBeUndefined()
	expect('noReferenceImage' in style).toBe(false)
	expect(style.references).toHaveLength(1)
	const [reference] = style.references ?? []
	expect(reference.path).toBe(`assets/style/sample-${chosen.id}.webp`)
	expect(reference.assetType).toBe('sprite')
	expect(reference.origin).toBe('sample')
	expect(reference.tags).toEqual({ gender: 'female', age: 'teen' })
	expect(reference.description).toContain('角色ada')
	// 正式参考字节存在且是图片。
	expect(
		(await sharp(await project.readFile(reference.path)).metadata()).format,
	).toBe('webp')
	// 未选中的候选被删除，选中的原文件也清掉（字节已在正式参考里）。
	await expect(project.statFile(chosen.path)).rejects.toMatchObject({
		code: 'ENOENT',
	})
	await expect(project.statFile(dropped.path)).rejects.toMatchObject({
		code: 'ENOENT',
	})
	const remaining = await project
		.listDirectory('assets/style/samples')
		.catch(() => [] as string[])
	expect(remaining.filter((name) => name.endsWith('.webp'))).toEqual([])
	// bible/style.json 持久化：重读后的条目不再有兜底标记。
	const stored = await project.read(projectFiles.style({ level: 'series' }))
	const entry = stored.entries.find((item) => item.id === 'style')
	expect(entry?.source).toEqual({ kind: 'sample' })
	expect(entry?.noReferenceImage).toBeUndefined()
	// productionBible 解析到的画风现在有真实参考图：兜底链终结。
	await seedWork(project)
	const { art } = await productionBible(project, volumeId, workId)
	expect(art.style.references).toHaveLength(1)
	expect(art.style.noReferenceImage).toBeUndefined()
})

// --- 7. 定稿写入真实参考图后丢弃兜底标记 ----------------------------------------

test('finalizing the style card drops noReferenceImage and the none source when real references land', async () => {
	// 确认点 1 随视觉设定工作台废止（visual-direction 任务 06）：画风条目的
	// 定稿变换——参考图落齐后丢弃 noReferenceImage 与 kind-'none' 来源、
	// 保留 library 等真实来源——搬进 session.ts confirmSeriesStyleReferences，
	// 由 finalizeCard 命令触发。本测试经 runtime 命令注册表驱动真实的
	// production.finalizeCard（与界面同一条路径），不断言已随确认点删除的
	// 「从候选抄参考图」行为——新流程的参考图只来自向导供图/画风库/原作
	// 插图/样张，定稿不再抄写任何候选。
	const root = await tempRoot()
	const projectDir = join(root, 'project')
	const seeded = await Project.create(projectDir, seriesSeed)
	const volumeId = 'vol-a'
	const styleWorkId = '00000000-0000-4000-8000-0000000000b2'
	await seeded.write(projectFiles.volume(volumeId), {
		formatVersion,
		volumeId,
		title: '第一卷',
		workIds: [styleWorkId],
	})
	await seeded.write(projectFiles.work(volumeId, styleWorkId), {
		formatVersion,
		workId: styleWorkId,
		title: seriesSeed.title,
		chapterIds: ['ch1'],
		version: 0,
		minReaderVersion: 1,
		appVersion: '0.1.0',
		language: 'zh-CN',
		settings: defaultWorkSettings(),
	})
	await seeded.write(
		projectFiles.chapter({ volumeId, workId: styleWorkId, chapterId: 'ch1' }),
		{
			formatVersion,
			chapterId: 'ch1',
			title: '第一章',
			paragraphIds: ['p0001'],
			sceneIds: [],
			cg: [],
		},
	)
	// readImportWizard 在定稿路径上必读：最小合法 import-report。structure
	// 是向导扩展字段（schema 为 open object），与 m4-series-production 同一
	// 写入模式——类型边界处一次性命名扩展形状。
	await seeded.write(projectFiles.importReport, {
		formatVersion,
		volumeSuggestions: [],
		check: { title: seriesSeed.title, language: 'zh-CN', chapterFindings: [] },
		structure: { volumes: [], findings: [] },
	} as never)
	// 真实参考图文件：productionBible 按文件存在性过滤引用。
	await seeded.writeFile('assets/style/ref-1.webp', await png('#aa4400'))
	// 一张第一章角色卡（不定稿、无候选）：firstChapterReady 不成立——
	// 定稿只跑画风变换，章节不开工。
	seeded.tasks.registerWork({ workId: styleWorkId, title: seriesSeed.title })
	registerCards(seeded, styleWorkId, [
		{ cardId: 'style', kind: 'style' },
		{ cardId: 'traveler', kind: 'character', firstChapter: true },
	])
	seeded.close()

	const dataDir = join(root, 'data')
	await mkdir(join(dataDir, 'projects'), { recursive: true })
	await writeFile(join(dataDir, 'projects', styleWorkId), projectDir)
	const runtime = createCreatorRuntime({
		dataDir,
		generation: 1,
		cipher: createTestCipher(),
		keychainAvailable: true,
		onEvent: () => {},
	})
	try {
		await runtime.config.update({
			models: { main: { ...wireModel, inheritFast: false } },
		})
		const finalizeStyle = () =>
			runtime.registry.run(
				'production.finalizeCard',
				{ workId: styleWorkId, cardId: 'style' },
				new AbortController().signal,
			)
		const readStyleEntry = async () => {
			using reopened = await Project.open(projectDir)
			const document = await reopened.read(
				projectFiles.style({ level: 'series' }),
			)
			return document.entries.find((item) => item.id === 'style')
		}
		const reference = {
			path: 'assets/style/ref-1.webp',
			description: '创作者提供的画风参考',
		}
		// 纯文字兜底条目（noReferenceImage + source none）带真实参考图走
		// 定稿：两个兜底标记都必须消失（移除而不是置 false），参考图沿用
		// 条目已有 references，状态转 confirmed。
		{
			using writer = await Project.open(projectDir)
			await writer.write(projectFiles.style({ level: 'series' }), {
				formatVersion,
				entries: [{ ...fallbackStyle(), references: [reference] }],
			})
		}
		await finalizeStyle()
		const entry = await readStyleEntry()
		expect(entry?.status).toBe('confirmed')
		expect(entry?.references).toEqual([reference])
		expect(entry && 'noReferenceImage' in entry).toBe(false)
		expect(entry && 'source' in entry).toBe(false)

		// library 来源的条目定稿后来源保留——定稿确认的是参考图，不改画风
		// 出处。重开画风卡回草稿再定稿一次，驱动同一条路径。
		{
			using writer = await Project.open(projectDir)
			const libraryStyle: Style = {
				id: 'style',
				status: 'candidate',
				description: '库画风',
				source: { kind: 'library', styleId: 'lib', version: 1 },
				references: [reference],
			}
			await writer.write(projectFiles.style({ level: 'series' }), {
				formatVersion,
				entries: [libraryStyle],
			})
		}
		await runtime.registry.run(
			'production.reopenCard',
			{ workId: styleWorkId, cardId: 'style' },
			new AbortController().signal,
		)
		await finalizeStyle()
		const again = await readStyleEntry()
		expect(again?.source).toEqual({
			kind: 'library',
			styleId: 'lib',
			version: 1,
		})
		expect(again && 'noReferenceImage' in again).toBe(false)
	} finally {
		await runtime.shutdown()
	}
})

// --- 8. 所有者层级：外层已有条目时参考图路径跟随外层 ------------------------------

test('binding from a work scope writes references relative to the existing series-level owner', async () => {
	const root = await tempRoot()
	using project = await createProject(root)
	await seedWork(project)
	// 系列级已有一条 style 条目：从 work 作用域绑定时条目写回系列级，
	// 参考图路径必须以系列级目录为基准——不以 work 内层目录为基准。
	await project.write(projectFiles.style({ level: 'series' }), {
		formatVersion,
		entries: [
			{
				id: 'style',
				status: 'candidate' as const,
				description: '旧条目',
			},
		],
	})
	const seeded = await seedStyle({
		userDescription: '系列级绑定',
		version: 1,
		referenceMode: 'originals',
		originals: [{ fileName: 'upload.png', bytes: await png('#c06060') }],
		samples: [
			{ id: 'scopesmp1', status: 'confirmed', bytes: await png('#13579b') },
		],
	})
	const originalRefId = seeded.record.references[0].id
	const workScope = { level: 'work' as const, volumeId, workId }
	const ctx = { ...artContext(project), scope: workScope }

	const style = await bindLibraryStyle(
		ctx,
		seeded.store,
		seeded.stylesDir,
		seeded.styleId,
	)

	// references 全部落在系列级 assets/style/ 下，文件真实存在于该处。
	for (const reference of style.references ?? []) {
		expect(reference.path.startsWith('assets/style/')).toBe(true)
		await expect(project.statFile(reference.path)).resolves.toBeDefined()
	}
	expect(
		style.references?.some((reference) =>
			reference.path.startsWith('volumes/'),
		),
	).toBe(false)
	expect(style.references?.[0].path).toBe(
		`assets/style/local/${originalRefId}.png`,
	)
	expect(style.references?.[1].path).toBe('assets/style/scopesmp1.webp')
	// 条目写进系列级的 bible/style.json（所有者），work 级不出现新文件。
	const seriesDocument = await project.read(
		projectFiles.style({ level: 'series' }),
	)
	const stored = seriesDocument.entries.find((item) => item.id === 'style')
	expect(stored?.source).toEqual({
		kind: 'library',
		styleId: seeded.styleId,
		version: 1,
	})
	expect(stored?.references).toHaveLength(2)
	await expect(
		project.statFile(projectFiles.style(workScope).path),
	).rejects.toMatchObject({ code: 'ENOENT' })
	// work 内层目录里没有任何误落的参考图。
	await expect(
		project.statFile(
			`volumes/${volumeId}/works/${workId}/assets/style/scopesmp1.webp`,
		),
	).rejects.toMatchObject({ code: 'ENOENT' })
})

test('adoptIllustrationStyle writes references relative to the existing series-level owner', async () => {
	const root = await tempRoot()
	using project = await createProject(root)
	await seedWork(project)
	await project.write(projectFiles.style({ level: 'series' }), {
		formatVersion,
		entries: [
			{
				id: 'style',
				status: 'candidate' as const,
				description: '旧条目',
			},
		],
	})
	await project.writeFile('assets/colour1.png', await png('#3a7bd5'))
	const workScope = { level: 'work' as const, volumeId, workId }

	const style = await adoptIllustrationStyle(
		project,
		workScope,
		workScope,
		[{ id: 'colour1', cachePath: 'assets/colour1.png' }],
		'原作氛围',
	)

	expect(style.references?.[0].path).toBe(
		'assets/style/illustration-colour1.webp',
	)
	await expect(
		project.statFile('assets/style/illustration-colour1.webp'),
	).resolves.toBeDefined()
	const seriesDocument = await project.read(
		projectFiles.style({ level: 'series' }),
	)
	expect(
		seriesDocument.entries.find((item) => item.id === 'style')?.references,
	).toHaveLength(1)
})

// --- 9. 样张转正的来源保留 -------------------------------------------------------

test('chooseStyleSample keeps a library source untouched and only replaces the none fallback', async () => {
	const root = await tempRoot()
	using project = await createProject(root)
	await writeCharacterFile(project, [majorCharacter('ada', 'ch-1')])
	// library 来源的条目（参考列表意外为空——比如绑定时库里还没有已确认
	// 样本）：追加样张不覆盖创作者既有来源，描述仍记 library。
	const librarySource = {
		kind: 'library' as const,
		styleId: 'lib-style',
		version: 4,
	}
	await project.write(projectFiles.style({ level: 'series' }), {
		formatVersion,
		entries: [
			{
				id: 'style',
				status: 'candidate' as const,
				description: '库画风描述',
				source: librarySource,
				noReferenceImage: true,
			},
		],
	})
	const ctx = artContext(project)
	ctx.render = async () => ({ bytes: await png('#778899', 64, 96) })
	const [sample] = await generateStyleSamples(ctx, {
		firstVolumeChapters: ['ch-1'],
		count: 1,
	})

	const chosen = await chooseStyleSample(project, sample)
	expect(chosen.source).toEqual(librarySource)
	expect('noReferenceImage' in chosen).toBe(false)
	expect(chosen.references).toHaveLength(1)
	const stored = await project.read(projectFiles.style({ level: 'series' }))
	expect(stored.entries[0].source).toEqual(librarySource)

	// 纯文字兜底（source none）选中样张后来源转记 sample——
	// 覆盖既有 chooseStyleSample 测试之外的另一半规则。
	await project.write(projectFiles.style({ level: 'series' }), {
		formatVersion,
		entries: [fallbackStyle()],
	})
	const [again] = await generateStyleSamples(ctx, {
		firstVolumeChapters: ['ch-1'],
		count: 1,
	})
	const replaced = await chooseStyleSample(project, again)
	expect(replaced.source).toEqual({ kind: 'sample' })
})

test('rebinding a library style removes stale previously bound reference files while keeping main-visual.webp', async () => {
	const root = await tempRoot()
	using project = await createProject(root)
	const first = await seedStyle({
		userDescription: '第一套画风',
		samples: [
			{ id: 'oldsample1', status: 'confirmed', bytes: await png('#112233') },
		],
	})
	const second = await seedStyle({
		userDescription: '第二套画风',
		samples: [
			{ id: 'newsample2', status: 'confirmed', bytes: await png('#445566') },
		],
	})
	await project.writeFile('assets/style/main-visual.webp', await png('#778899'))

	await bindLibraryStyle(
		artContext(project),
		first.store,
		first.stylesDir,
		first.styleId,
	)
	await expect(
		project.statFile('assets/style/oldsample1.webp'),
	).resolves.toBeDefined()

	const bound = await bindLibraryStyle(
		artContext(project),
		second.store,
		second.stylesDir,
		second.styleId,
	)
	expect(bound.references?.map((reference) => reference.path)).toEqual([
		'assets/style/newsample2.webp',
	])
	await expect(
		project.statFile('assets/style/oldsample1.webp'),
	).rejects.toMatchObject({ code: 'ENOENT' })
	await expect(
		project.statFile('assets/style/newsample2.webp'),
	).resolves.toBeDefined()
	await expect(
		project.statFile('assets/style/main-visual.webp'),
	).resolves.toBeDefined()
})
