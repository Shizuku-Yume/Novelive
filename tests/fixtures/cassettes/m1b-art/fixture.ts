import {
	type AssetRegistry,
	projectFiles,
	type Style,
} from '@novelive/format/model'
import sharp from 'sharp'
import {
	type ArtBible,
	ArtProduction,
	directChapterArt,
} from '../../../../packages/creator/src/pipeline/art'
import { saveWebp } from '../../../../packages/creator/src/pipeline/art/install'
import {
	type ArtContext,
	type Options as ArtOptions,
	createArtContext,
	outputSize,
	resizeProfile,
	writeRegistry,
} from '../../../../packages/creator/src/pipeline/art/production'
import {
	drawCostumeBatch,
	drawMainVisual,
} from '../../../../packages/creator/src/pipeline/art/visual-workbench'
import {
	type Profile,
	readProfiles,
	recordProfile,
} from '../../../../packages/creator/src/pipeline/postprocess'
import type { Project } from '../../../../packages/creator/src/project'
import { persistOwnedEntries } from '../../../../packages/creator/src/project/series/ownership'
import {
	createReplayFetch,
	type ReplayOptions,
} from '../../../../packages/creator/src/replay'

export const directory = 'tests/fixtures/cassettes/m1b-art'
const baseUrl = 'https://relay.invalid/v1'
const apiKey = 'offline-placeholder'
const text = {
	baseUrl,
	apiKey,
	contextWindow: 12_000,
	maxOutputTokens: 4096,
	format: 'openai-completions',
	compat: 'auto',
} as const
export const main = { ...text, model: 'offline-art-main' }
export const bible: ArtBible = {
	style: { id: 'style', status: 'candidate', description: '柔和赛璐璐插画' },
	characters: [
		{
			id: 'ada',
			name: 'Ada',
			aliases: [],
			status: 'confirmed',
			firstSeenChapter: 'c1',
			major: true,
			costumes: [{ id: 'uniform', description: '蓝色制服' }],
			expressions: [{ id: 'angry', description: '双眉压低、牙关紧咬' }],
			appearance: {
				description: '黑发、蓝眼',
				anchorFeatures: ['黑发', '发卡'],
				keyColors: {
					hair: 'black hair',
					eyes: 'blue eyes',
					clothing: 'blue uniform',
				},
			},
		},
	],
	locations: [
		{
			id: 'room',
			name: 'Room',
			status: 'confirmed',
			description: '教室，中央一扇窗',
		},
	],
}
export const empty: AssetRegistry = { formatVersion: 1, entries: [] }
export const script =
	'scene 教室\nsource p0001-p0001\n\nada: 窗外下雨了。 #0010\n'
export const directorResult = {
	directives: [
		{ afterLineId: '', op: 'bg', args: { asset: 'room/rain' } },
		{
			afterLineId: '',
			op: 'show',
			args: { asset: 'ada/uniform/furious', slot: 'center' },
		},
		{ afterLineId: '', op: 'cg', args: { asset: 'cg-window' } },
		{
			afterLineId: '0010',
			op: 'show',
			args: { asset: 'ada/coat/neutral', slot: 'center' },
		},
	],
	newAssets: [
		{
			id: 'room/rain',
			kind: 'variant',
			description: '窗外下着雨',
			reason: '雨天变体首次出现',
		},
		{
			id: 'ada/uniform/furious',
			kind: 'expression',
			description: '眉毛压低的立绘',
			reason: '愤怒情绪节拍',
		},
		{
			id: 'cg-window',
			kind: 'cg',
			description: 'Ada 在教室窗前',
			reason: '关键时刻',
		},
		{
			id: 'ada/coat/neutral',
			kind: 'character',
			description: 'Ada 换上外套',
			reason: '换装首次出现',
		},
	],
	merges: { 'ada/uniform/furious': 'ada/uniform/angry' },
}

export const projectSeed = {
	formatVersion: 1,
	seriesId: 'art-fixture',
	title: 'The classroom',
	volumeIds: ['v1'],
} as const

export function options(
	replay: ReplayOptions,
	imageModel = 'offline-art-image',
	visualModel = 'offline-art-visual',
	profile: Profile = {
		mode: 'off',
		tier: 'anime',
	},
	retries = 1,
	concurrency = 2,
): ArtOptions {
	return {
		replay,
		main,
		fast: { ...text, model: 'offline-art-fast' },
		visual: { ...text, model: visualModel, vision: true },
		image: {
			baseUrl,
			apiKey,
			model: imageModel,
			nativeMaxEdge: 1536,
			concurrency,
			retries,
			quality: 'medium',
			postProcess: profile.mode,
			upscaleTier: profile.tier,
		},
	}
}

export function service(
	project: Project,
	replay: ReplayOptions,
	imageModel = 'offline-art-image',
	visualModel = 'offline-art-visual',
	profile: Profile = {
		mode: 'off',
		tier: 'anime',
	},
	retries = 1,
	concurrency = 2,
) {
	return new ArtProduction(
		project,
		options(replay, imageModel, visualModel, profile, retries, concurrency),
	)
}

export function picture(
	width: number,
	height: number,
	transparent: boolean,
	clipped = false,
) {
	const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}">
	${transparent ? '' : `<rect width="${width}" height="${height}" fill="#567"/>`}
	<rect x="${width / 3}" y="${clipped ? 0 : height / 8}" width="${width / 3}" height="${(height * 7) / 8}" fill="#456def"/>
	</svg>`
	const image = sharp(Buffer.from(svg))
	return (transparent ? image : image.removeAlpha()).png().toBuffer()
}

/**
 * 工作台流程的画风定稿持久态（session.ts confirmSeriesStyleReferences 的
 * fixture 级复刻）：创作者供图照常通过检查后处理管线落进 assets/style/，
 * 条目转 confirmed 并写进系列设定集——任务 06 后「主视觉 + 补充参考」的
 * 三选一确认页不复存在，画风参考就是创作者拖进向导的图本身。
 */
async function confirmStyle(
	ctx: ArtContext,
	creatorReferences: readonly { cachePath: string; description: string }[],
): Promise<Style> {
	const references: NonNullable<Style['references']> = []
	for (const [index, source] of creatorReferences.entries()) {
		const path = `assets/style/reference-${index + 1}.webp`
		await saveWebp(
			ctx,
			path,
			await ctx.project.readFile(source.cachePath),
			outputSize(ctx, false),
			resizeProfile(ctx),
		)
		await writeRegistry(ctx, async () => {
			const profile = (await readProfiles(ctx.project))[source.cachePath]
				?.profile
			await recordProfile(ctx.project, path, profile ?? resizeProfile(ctx))
		})
		references.push({ path, description: source.description })
	}
	const { noReferenceImage: _dropped, source, ...rest } = bible.style
	const style: Style = {
		...rest,
		...(source && source.kind !== 'none' ? { source } : {}),
		status: 'confirmed',
		...(references.length ? { references } : {}),
	}
	await writeRegistry(ctx, () =>
		persistOwnedEntries(
			ctx.project,
			ctx.options.readScope ?? ctx.scope,
			ctx.scope,
			projectFiles.style,
			[style],
		),
	)
	return style
}

/**
 * 视觉设定工作台流程的出图管线定稿段（取代确认点 1 的 candidates +
 * confirmVisual 驱动）：造型候选按组画出、定稿一张装成立绘基准，画风卡
 * 定稿写 confirmed 参考并触发一张主视觉——与 session.ts 的准备/定稿序列
 * 同一持久终态，同一批管线请求因此进磁带。
 */
export async function runArt(project: Project, replay: ReplayOptions) {
	const art = service(project, replay)
	const ctx = createArtContext(project, options(replay))
	await project.writeFile(
		'assets/creator-style.png',
		await picture(320, 180, false),
	)
	// 画风定稿：创作者参考图落库、条目转 confirmed，随后一张主视觉
	// （只用于主色与封面，不决定画风）。
	const style = await confirmStyle(ctx, [
		{
			cachePath: 'assets/creator-style.png',
			description: '创作者提供的画风参考',
		},
	])
	const mainVisual = await drawMainVisual(ctx, { ...bible, style })
	// 造型首批候选（画风已定稿，门禁放行）：ada/uniform 3 张。
	const adaCostumes = bible.characters[0].costumes
	if (!adaCostumes?.length)
		throw new Error('Fixture bible is missing ada costumes')
	const batch = await drawCostumeBatch(
		ctx,
		{ ...bible, style },
		bible.characters[0],
		adaCostumes[0],
	)
	const confirmed = { ...bible, style }
	const manifest = await directChapterArt(
		script,
		confirmed,
		await art.registry(),
		{ main, fetch: createReplayFetch(replay) },
	)
	const chapter = {
		volumeId: 'v1',
		workId: '00000000-0000-0000-0000-000000000001',
		chapterId: 'c1',
	}
	await project.write(projectFiles.chapter(chapter), {
		formatVersion: 1,
		chapterId: 'c1',
		title: '教室',
		sceneIds: [],
		paragraphIds: ['p0001'],
		cg: [],
	})
	const jobs = await art.register(
		manifest.items,
		confirmed,
		manifest.merges,
		chapter,
	)
	// 角色定稿的安装副作用（session.ts installCostumeCandidate 同一路径）：
	// 指定候选覆盖写进 asset-registry 的 ada/uniform/neutral。确认点 1 时代
	// 选的是 costume-3；工作台语义的等效选择是最新版第一张之后的候选——
	// 保留「不是第一张」的覆盖语义，选第 3 张。
	await art.adopt('ada/uniform/neutral', batch.candidates[2].cachePath)
	const results = []
	for (const job of jobs)
		results.push(
			await art.draw(job, confirmed, manifest.cgReferences.get(job.assetId)),
		)
	return {
		art,
		batch,
		mainVisual,
		style,
		manifest,
		jobs,
		results,
		confirmed,
		chapter,
	}
}

export async function runFailures(project: Project, replay: ReplayOptions) {
	const art = service(project, replay, 'offline-art-bad-image')
	const jobs = await art.register(
		[
			{
				id: 'broken/neutral/neutral',
				kind: 'character',
				description: '损坏立绘',
			},
			{ id: 'broken/day', kind: 'location', description: '损坏背景' },
			{ id: 'cg-rejected', kind: 'cg', description: '审核不通过' },
			{ id: 'cg-unsupported', kind: 'cg', description: '接口能力不支持' },
			{ id: 'cg-moderated', kind: 'cg', description: '内容审核' },
		],
		bible,
	)
	const results = []
	for (const job of jobs) {
		const renderer =
			job.assetId === 'cg-rejected'
				? service(
						project,
						replay,
						'offline-art-image',
						'offline-art-visual-fail',
					)
				: job.assetId === 'cg-unsupported'
					? service(project, replay, 'offline-art-unsupported')
					: job.assetId === 'cg-moderated'
						? service(project, replay, 'offline-art-moderation')
						: art
		results.push(await renderer.draw(job, bible))
	}
	return { art, jobs, results }
}
