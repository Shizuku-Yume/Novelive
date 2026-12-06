import { randomUUID } from 'node:crypto'
import {
	type Character,
	formatVersion,
	overlayEntries,
	type ProjectScope,
	projectFiles,
	type Style,
} from '@novelive/format/model'
import { writeAuditedFiles } from '../../editor/history/storage'
import { encodeProjectDocument, type Project } from '../../project'
import { entryOwner } from '../../project/series/ownership'
import { optionalFile, resolveBible } from '../../project/series/resolve'
import { sampleSize, toLosslessWebp } from '../../style-library/analysis/steps'
import { characterBriefFallback, styleDescriptionText } from './drawing'
import { imageRenderer } from './models'
import type { ArtContext } from './production'
import { compileImagePrompt, type PainterSlots } from './prompt'

/**
 * 画风样张：作品没有任何画风参考时（spec「画风怎么定」第三档），用书中
 * 主要角色各画一张立绘候选，创作者挑中的那张写成本作的画风参考，全作
 * 出图就有了一致的画风锚点。样张画出来什么样，以后的图就是什么样，
 * 所以出图走与生产线完全相同的提示词通道（compileImagePrompt）与渲染
 * 句柄（art context 的 render 可注入、replay/磁带兼容，测试用 NL_REPLAY
 * 磁带或 mock 的 imageRenderer 驱动）。
 *
 * 存储布局（工程内，相对路径；根目录跟随 style 条目所有者的层级——系列级
 * 画风条目在工程根的 assets/style/ 下，卷/作品级条目在对应层级目录下）：
 * - `assets/style/samples/<sampleId>.webp`：候选样张（无损 webp），落盘
 *   即写入；chooseStyleSample 后整批删除（含被选中的原文件——正式参考
 *   已是 samples 目录外的副本）。
 * - `assets/style/sample-<sampleId>.webp`：选中后复制成的正式画风参考，
 *   路径写进 bible/style.json 的 references（assetType 'sprite'、
 *   origin 'sample'、tags 取角色的 figure），与生产线其余画风参考同规则。
 */

/** 一次生成样张的角色上界：最多取前 4 名主要角色，防止角色表膨胀时烧钱。 */
export const styleSampleLimit = 4

/** 画风样张在工程内的存放目录（style 条目所有者层级下的 assets/style/ 内）。 */
export const styleSampleDirectory = 'assets/style/samples'

export type StyleSample = {
	/** 样张 ID（随机短 ID，与文件名一致）。 */
	id: string
	/** 工程内相对路径：`assets/style/samples/<id>.webp`。 */
	path: string
	/** 画这张样张用的主要角色。 */
	characterId: string
	characterName: string
}

export type GenerateStyleSamplesInput = {
	/** 第一卷的章节 ID 列表：决定哪些角色算「第一章出场的主要角色」。 */
	firstVolumeChapters: readonly string[]
	/** 生成张数，默认 3，上界 styleSampleLimit；实际张数不超过主要角色数。 */
	count?: number
}

export type StyleSampleProgress = (update: {
	imagesDone: number
	imagesTotal: number
	detail?: string
}) => void

/**
 * 选出画风样张要画的主要角色：与确认点 1 的覆盖范围同一套规则
 * （candidates.ts：major 标记且 firstSeenChapter 落在第一卷章节列表内），
 * 按设定集顺序取前 limit 名。
 */
export function styleSampleCharacters(
	characters: readonly (Character & { major?: boolean })[],
	firstVolumeChapters: readonly string[],
	limit = styleSampleLimit,
): (Character & { major?: boolean })[] {
	return characters
		.filter(
			(character) =>
				character.major &&
				character.firstSeenChapter !== undefined &&
				firstVolumeChapters.includes(character.firstSeenChapter),
		)
		.slice(0, limit)
}

function sampleSlots(character: Character): PainterSlots {
	const costume = character.costumes?.[0]?.description
	return {
		subject: `${character.name}${costume ? `穿着${costume}` : ''}。`,
		// 基准立绘规则同生产线（prompts/art.painter.md）：能搭配任何表情的
		// 自然站姿、表情中性；光线由编译器的 spriteLighting 固定句接管，
		// 槽位留空不进内容段。
		pose: '自然站立，双手垂在身侧，面向观者，表情中性。',
		camera: '',
		lighting: '',
		mood: '',
	}
}

function sampleStyle(bible: { style: readonly Style[] }): Style {
	// 纯文字兜底条目没有参考图：多条兜底并存时（合成/visual lane 的兜底
	// 在各层级的重复写入）引用列空的是同一条的副本，选带引用的那条——
	// 样张是「还没有参考图」的补救，不该把参考图已存在的条目重复覆盖。
	return (
		bible.style.find(
			({ status, references }) => status === 'confirmed' && references?.length,
		) ??
		bible.style.find(({ status }) => status === 'confirmed') ??
		bible.style.find(({ references }) => references?.length) ??
		bible.style[0]
	)
}

/**
 * 为没有画风参考的作品生成画风样张：每个主要角色一张立绘（无参考图——
 * 这正是样张存在的意义），落在 `assets/style/samples/` 下，返回全部样张
 * 的 id 与路径。渲染句柄取自 art context（`ctx.render` 未注入时经
 * imageRenderer 现造，replay 选项与生产线出图一致）；任何一张失败即整体
 * 抛错，已落盘的样张文件留在 samples 目录（重跑生成新一批，
 * chooseStyleSample 时整批清掉）。
 */
export async function generateStyleSamples(
	ctx: ArtContext,
	input: GenerateStyleSamplesInput,
	progress?: StyleSampleProgress,
): Promise<StyleSample[]> {
	const bible = await resolveBible(
		ctx.project,
		ctx.options.readScope ?? ctx.scope,
	)
	const style = sampleStyle(bible)
	if (!style)
		throw new Error('设定集里还没有画风条目，先完成准备流程再生成画风样张')
	if (style.references?.length)
		throw new Error('已有画风参考的作品不需要画风样张')
	const count = Math.max(
		1,
		Math.min(styleSampleLimit, Math.floor(input.count ?? 3)),
	)
	const characters = styleSampleCharacters(
		bible.character,
		input.firstVolumeChapters,
		count,
	)
	if (!characters.length)
		throw new Error('设定集里没有第一章出场的主要角色，没法画画风样张')
	// 与 paint() 同一条渲染路径：句柄懒构造，注入的 ctx.render（测试/mock）
	// 优先；replay 走 options.imageGenerationReplay，磁带回放兼容。
	ctx.render ??= imageRenderer(
		ctx.options.image,
		ctx.options,
		ctx.options.imageGenerationReplay,
	)
	const render = ctx.render
	const styleScope = await entryOwner(
		ctx.project,
		ctx.options.readScope ?? ctx.scope,
		ctx.scope,
		projectFiles.style,
		style.id,
	)
	const base = projectFiles
		.style(styleScope)
		.path.replace('bible/style.json', '')
	const directory = `${base}${styleSampleDirectory}`

	const total = characters.length
	progress?.({ imagesDone: 0, imagesTotal: total, detail: '生成画风样张' })
	const samples: StyleSample[] = []
	let done = 0
	for (const character of characters) {
		ctx.options.signal?.throwIfAborted()
		const prompt = compileImagePrompt(
			{
				kind: 'character',
				description: `${character.name}的立绘。`,
				characterDescriptionFallback: characterBriefFallback(
					character,
					character.costumes?.[0]?.description,
				),
				style: styleDescriptionText(style),
				references: [],
				characters: [character],
				keep: [],
			},
			sampleSlots(character),
		)
		progress?.({
			imagesDone: done,
			imagesTotal: total,
			detail: `生成画风样张：${character.name}`,
		})
		ctx.options.signal?.throwIfAborted()
		const result = await render(prompt, [], sampleSize(true), true)
		if ('error' in result) {
			// 取消是中断不是失败（同画风库样本的语义）。
			if (result.error.code === 'cancelled')
				ctx.options.signal?.throwIfAborted()
			throw new Error(result.error.message)
		}
		const id = randomUUID().replaceAll('-', '').slice(0, 12)
		const path = `${directory}/${id}.webp`
		await ctx.project.writeFile(path, await toLosslessWebp(result.bytes))
		// 已完成的付费生成先落盘再响应中断，与画风库样本同一规则。
		ctx.options.signal?.throwIfAborted()
		samples.push({
			id,
			path,
			characterId: character.id,
			characterName: character.name,
		})
		done += 1
		progress?.({
			imagesDone: done,
			imagesTotal: total,
			detail: `生成画风样张：${character.name}`,
		})
	}
	return samples
}

/**
 * 把选中的样张写成本作的画风参考：复制到 `assets/style/`（samples 目录外，
 * 与主视觉等其余参考同层），references 追加一条 assetType 'sprite'、
 * origin 'sample'、tags 取该角色 figure 的条目，并清掉 binding 引入的
 * 「没有参考图」标记（source.kind 为 'none' 时整段来源标记移除——已有
 * 真实参考图，纯文字兜底状态不再成立；library / illustration 来源原样
 * 保留，追加样张不覆盖创作者既有来源）。随后删除 `assets/style/samples/`
 * 整批候选：未选中的是废稿，选中的那份字节已经复制成正式参考。
 */
export async function chooseStyleSample(
	project: Project,
	sample: Pick<StyleSample, 'id' | 'path' | 'characterId'>,
	options: {
		scope?: ProjectScope
		readScope?: ProjectScope
		// 视觉设定工作台的调用方把 visual lane 解析出的兜底画风条目显式
		// 传入：工作台样张（candidates/style/sample/）服务于纯文字兜底，
		// 而兜底条目经常根本没落盘（productionBible 的内存兜底链）——
		//  bible 里查不到条目不是拒绝的理由，传入的条目就是要写的那条。
		baseStyle?: Style
	} = {},
): Promise<Style> {
	const scope = options.scope ?? { level: 'series' }
	const readScope = options.readScope ?? scope
	const bible = await resolveBible(project, readScope)
	const style = options.baseStyle ?? sampleStyle(bible)
	if (!style) throw new Error('设定集里还没有画风条目')
	// id 与路径经 IPC round-trip 回来：id 必须是生成时下发的目录安全短 ID，
	// 路径必须是样张候选——探索通道（assets/style/samples/）与工作台通道
	// （candidates/style/sample/v<version>/）都接受，拒绝把任意工程文件
	// 复制成参考。
	if (!/^[0-9a-f]{12}$/.test(sample.id))
		throw new Error(`画风样张 ID 无效：${sample.id}`)
	const explorationSuffix = `${styleSampleDirectory}/${sample.id}.webp`
	const workbenchSuffix = `candidates/style/sample/${sample.id}.webp`
	const workbenchVersioned = new RegExp(
		`candidates/style/sample/v\\d+/${sample.id}\\.webp$`,
	)
	if (
		!sample.path.endsWith(explorationSuffix) &&
		!sample.path.endsWith(workbenchSuffix) &&
		!workbenchVersioned.test(sample.path)
	)
		throw new Error(`画风样张路径无效：${sample.path}`)
	// 样张文件必须存在——id 是创作者在界面点选的那张，读不到说明文件被
	// 外部动过，拒绝写入比静默跳过诚实。
	const bytes = await project.readFile(sample.path)
	const character = bible.character.find(({ id }) => id === sample.characterId)

	const styleScope = await entryOwner(
		project,
		readScope,
		scope,
		projectFiles.style,
		style.id,
	)
	const base = projectFiles
		.style(styleScope)
		.path.replace('bible/style.json', '')
	const referencePath = `${base}assets/style/sample-${sample.id}.webp`

	const reference: NonNullable<Style['references']>[number] = {
		path: referencePath,
		description: character ? `画风样张：${character.name}` : '画风样张',
		assetType: 'sprite',
		origin: 'sample',
		...(character?.figure ? { tags: { ...character.figure } } : {}),
	}
	// 样张转正后「没有参考图」标记移除——参考图已经真实存在。来源按
	// 文档承诺处理：library / illustration 来源原样保留（描述仍来自它，
	// 追加样张不覆盖创作者既有来源），只有纯文字兜底的 'none' 换成
	// { kind: 'sample' }，记录「本作画风参考来自画风样张」的轨迹。
	const { noReferenceImage: _dropped, source, ...rest } = style
	const chosen: Style = {
		...rest,
		source: source && source.kind !== 'none' ? source : { kind: 'sample' },
		references: [...(style.references ?? []), reference],
	}
	// 与 style-binding.ts 同一套落盘语义：参考图字节和 bible/style.json
	// 合进一份 writeAuditedFiles 清单，要么一起落地要么一起不落地。
	const document = projectFiles.style(styleScope)
	const existing = await optionalFile(() => project.read(document))
	await writeAuditedFiles(
		project,
		new Map<string, string | Uint8Array>([
			[referencePath, bytes],
			[
				document.path,
				encodeProjectDocument(document, {
					...existing,
					formatVersion,
					entries: overlayEntries(existing?.entries ?? [], [chosen]),
				}),
			],
		]),
		() => {},
		true,
	)

	// 清掉 samples 目录里的候选文件。目录嵌在 style 条目所有者的层级下；
	// 读不到目录（从来没生成过样张）时没有东西可清。
	const directory = `${base}${styleSampleDirectory}`
	const names = await optionalFile(() => project.listDirectory(directory))
	for (const name of names ?? []) {
		if (!name.endsWith('.webp')) continue
		await project.removeFile(`${directory}/${name}`)
	}
	return chosen
}
