import type {
	BibleAssetDto,
	BibleAssetsListOutput,
	CanvasSnapshotDto,
	Proposal,
} from '@novelive/creator/contract'
import {
	type CrewProjectionFixture,
	createCrewProjectionFixture,
	VOLUME_ID,
	WORK_RUNNING,
} from '../agent-crew-ui/fixture'

export const HUB_WORK_ID = WORK_RUNNING
export const HUB_VOLUME_ID = VOLUME_ID

/** 所有夹具图片都放在用户数据目录 cache 下的这个子目录里。 */
export const CACHE_IMAGE_DIR = 'e2e-bible'

export interface BibleHubSourceChapter {
	chapterId: string
	title: string
	seq: number
}

export interface BibleHubSourceParagraph {
	chapterId: string
	paragraphId: string
	text: string
}

export interface BibleHubWorkExtras {
	bibleRevision: string
	proposals: Proposal[]
	sourceChapters: BibleHubSourceChapter[]
	sourceParagraphs: BibleHubSourceParagraph[]
	canvases: Partial<Record<CanvasSnapshotDto['kind'], CanvasSnapshotDto>>
	playerChapters: {
		chapterId: string
		title: string
		published: boolean
		progress: string
	}[]
}

export interface BibleHubFixture extends CrewProjectionFixture {
	extras: Record<string, BibleHubWorkExtras>
}

function version(
	workId: string,
	assetId: string,
	versionId: string,
	origin: 'painter' | 'user',
	status: 'candidate' | 'adopted' | 'rejected',
	cachePath: string,
	createdAt: number,
	summary: string,
) {
	return {
		versionId,
		workId,
		assetId,
		origin,
		sessionId: origin === 'painter' ? `sess-painter-${assetId}` : null,
		entryId: null,
		filePath: `assets/${assetId}.png`,
		cachePath,
		status,
		promptSummary: summary,
		inspectionSummary: '构图与色温符合水彩胶片画风。',
		createdAt,
	}
}

function asset(
	workId: string,
	assetId: string,
	kind: BibleAssetDto['kind'],
	status: BibleAssetDto['status'],
	candidates: ReturnType<typeof version>[],
	options: {
		baseAssetId?: string | null
		cachePath?: string
		revision?: number
		updatedAt: number
		depicts?: BibleAssetDto['depicts']
	},
): BibleAssetDto {
	const adopted = candidates.find((v) => v.status === 'adopted')
	return {
		assetId,
		workId,
		kind,
		scopeLevel: 'work',
		scopeId: workId,
		baseAssetId: options.baseAssetId ?? null,
		filePath: `assets/${assetId}.png`,
		cachePath: options.cachePath ?? adopted?.cachePath,
		status,
		currentContent: adopted
			? { contentId: adopted.versionId, path: adopted.filePath }
			: null,
		revision: options.revision ?? (candidates.length > 0 ? 1 : 0),
		provenance: 'work',
		depicts: options.depicts ?? null,
		updatedAt: options.updatedAt,
	}
}

const img = (name: string) => `${CACHE_IMAGE_DIR}/${name}.png`

/** 夹具里全部需要真实像素文件的 cache 相对路径（不含上传后动态生成的）。 */
export const FIXTURE_IMAGE_PATHS: readonly string[] = [
	img('lin-base-v1'),
	img('lin-calm-v1'),
	img('lin-smile-v1'),
	img('xiao-base-v1'),
	img('xiao-calm-v1'),
	img('harbor-day-v1'),
	img('harbor-night-v1'),
	img('harbor-rain-placeholder'),
	img('cg-arrival-v1'),
	img('cg-arrival-v2'),
	img('ill-01'),
	img('ill-02'),
	img('style-sample-v1'),
	img('style-sample-v2'),
	img('style-ref-1'),
	img('style-ref-2'),
	img('canvas-ill-1'),
	img('canvas-ill-2'),
]

function makeHubBibleAssets(
	workId: string,
	baseTs: number,
): BibleAssetsListOutput {
	const assets: BibleAssetDto[] = [
		asset(
			workId,
			'lin/base/base',
			'character',
			'drawn',
			[
				version(
					workId,
					'lin/base/base',
					'ver-lin-base-1',
					'painter',
					'adopted',
					img('lin-base-v1'),
					baseTs - 80_000,
					'凛的基础立绘：深蓝防水大衣，左腕旧铜表。',
				),
			],
			{ updatedAt: baseTs - 80_000, depicts: { characters: ['lin'] } },
		),
		asset(
			workId,
			'lin/base/calm',
			'expression',
			'drawn',
			[
				version(
					workId,
					'lin/base/calm',
					'ver-lin-calm-1',
					'painter',
					'adopted',
					img('lin-calm-v1'),
					baseTs - 79_000,
					'平静表情差分：微垂眼帘。',
				),
			],
			{
				baseAssetId: 'lin/base/base',
				updatedAt: baseTs - 79_000,
				depicts: { characters: ['lin'] },
			},
		),
		asset(
			workId,
			'lin/base/smile',
			'expression',
			'drawn',
			[
				version(
					workId,
					'lin/base/smile',
					'ver-lin-smile-1',
					'painter',
					'adopted',
					img('lin-smile-v1'),
					baseTs - 78_000,
					'微笑表情差分：嘴角放松。',
				),
			],
			{
				baseAssetId: 'lin/base/base',
				updatedAt: baseTs - 78_000,
				depicts: { characters: ['lin'] },
			},
		),
		asset(
			workId,
			'xiao/base/base',
			'character',
			'drawn',
			[
				version(
					workId,
					'xiao/base/base',
					'ver-xiao-base-1',
					'painter',
					'adopted',
					img('xiao-base-v1'),
					baseTs - 77_000,
					'潇的基础立绘：灰绿色防水外套。',
				),
			],
			{ updatedAt: baseTs - 77_000, depicts: { characters: ['xiao'] } },
		),
		asset(
			workId,
			'xiao/base/calm',
			'expression',
			'stale',
			[
				version(
					workId,
					'xiao/base/calm',
					'ver-xiao-calm-1',
					'painter',
					'adopted',
					img('xiao-calm-v1'),
					baseTs - 76_000,
					'潇的平静表情差分（基准立绘已更新，待重绘）。',
				),
			],
			{
				baseAssetId: 'xiao/base/base',
				updatedAt: baseTs - 30_000,
				depicts: { characters: ['xiao'] },
			},
		),
		asset(
			workId,
			'harbor-dock/day',
			'location',
			'drawn',
			[
				version(
					workId,
					'harbor-dock/day',
					'ver-harbor-day-1',
					'painter',
					'adopted',
					img('harbor-day-v1'),
					baseTs - 75_000,
					'旧港码头白天基准背景：晨雾与石阶。',
				),
			],
			{
				updatedAt: baseTs - 75_000,
				depicts: { location: 'harbor-dock' },
			},
		),
		asset(
			workId,
			'harbor-dock/night',
			'variant',
			'drawn',
			[
				version(
					workId,
					'harbor-dock/night',
					'ver-harbor-night-1',
					'painter',
					'adopted',
					img('harbor-night-v1'),
					baseTs - 74_000,
					'旧港码头夜晚变体：琥珀色灯箱。',
				),
			],
			{
				baseAssetId: 'harbor-dock/day',
				updatedAt: baseTs - 74_000,
				depicts: { location: 'harbor-dock' },
			},
		),
		asset(workId, 'harbor-dock/rain', 'variant', 'placeholder', [], {
			baseAssetId: 'harbor-dock/day',
			cachePath: img('harbor-rain-placeholder'),
			revision: 0,
			updatedAt: baseTs - 70_000,
			depicts: { location: 'harbor-dock' },
		}),
		asset(
			workId,
			'cg-ch01-arrival',
			'cg',
			'drawn',
			[
				version(
					workId,
					'cg-ch01-arrival',
					'ver-cg-1',
					'painter',
					'adopted',
					img('cg-arrival-v1'),
					baseTs - 60_000,
					'清晨薄雾中的旧港石阶，凛提着灯箱等待渡船。',
				),
				version(
					workId,
					'cg-ch01-arrival',
					'ver-cg-2',
					'painter',
					'candidate',
					img('cg-arrival-v2'),
					baseTs - 20_000,
					'重绘候选：雾钟入镜，构图更贴近第 1 章结尾。',
				),
			],
			{
				updatedAt: baseTs - 20_000,
				depicts: { characters: ['lin'], location: 'harbor-dock' },
			},
		),
		asset(workId, 'cg-ch02-fogbell', 'cg', 'pending', [], {
			revision: 0,
			updatedAt: baseTs - 10_000,
			depicts: { characters: ['lin'], location: 'harbor-dock' },
		}),
		asset(
			workId,
			'ill-import-01',
			'illustration',
			'drawn',
			[
				version(
					workId,
					'ill-import-01',
					'ver-ill-01',
					'user',
					'adopted',
					img('ill-01'),
					baseTs - 90_000,
					'原作第一卷彩页：雾中灯塔远景。',
				),
			],
			{ updatedAt: baseTs - 90_000, depicts: { location: 'harbor-dock' } },
		),
		asset(
			workId,
			'ill-import-02',
			'illustration',
			'drawn',
			[
				version(
					workId,
					'ill-import-02',
					'ver-ill-02',
					'user',
					'adopted',
					img('ill-02'),
					baseTs - 89_000,
					'原作插图：凛在灯塔机房检修雾灯。',
				),
			],
			{ updatedAt: baseTs - 89_000, depicts: { characters: ['lin'] } },
		),
		asset(
			workId,
			'style',
			'style',
			'drawn',
			[
				version(
					workId,
					'style',
					'ver-style-1',
					'painter',
					'adopted',
					img('style-sample-v1'),
					baseTs - 85_000,
					'画风样张：冷灰蓝水面与暖琥珀灯光。',
				),
				version(
					workId,
					'style',
					'ver-style-2',
					'painter',
					'candidate',
					img('style-sample-v2'),
					baseTs - 15_000,
					'画风样张候选：加强铅笔线稿的湿水彩晕染。',
				),
			],
			{ updatedAt: baseTs - 15_000 },
		),
	]

	return {
		workId,
		volumeId: HUB_VOLUME_ID,
		nextCursor: null,
		conflicts: [],
		bible: {
			character: [
				{
					id: 'lin',
					status: 'confirmed',
					name: '凛',
					aliases: ['守塔人'],
					major: true,
					firstSeenChapter: 'ch01',
					identity: '灯塔值守员',
					personality: '寡言、谨慎，习惯在雾天记录潮位。',
					speech: '句子短，几乎不用感叹号，潮位与灯光术语准确。',
					appearance: {
						description: '深蓝色防水邮差大衣，短发，左腕有旧铜表。',
						anchorFeatures: ['深蓝防水大衣', '左腕旧铜表', '腰间雾笛钥匙'],
						keyColors: {
							hair: '铅灰',
							eyes: '雾蓝',
							clothing: '深海军蓝',
						},
					},
					costumes: [{ id: 'base', description: '日常深蓝防风大衣' }],
					expressions: [
						{ id: 'calm', description: '平静微垂眼帘' },
						{ id: 'smile', description: '极少见的松弛微笑' },
					],
					voice: {
						samples: [
							{
								paragraphId: 'p0001',
								quote: '雾钟响了三声，渡船不会在这个潮位进港。',
							},
							{
								paragraphId: 'p0002',
								quote: '先把灯箱拨到低档，别惊动码头那边。',
							},
						],
						notes: '低沉平稳，很少提高音量。',
					},
					changes: [
						{
							chapterId: 'ch02',
							field: 'costumes.base',
							value: '第 2 章起大衣肘部打上深色补丁。',
						},
					],
				},
				{
					id: 'xiao',
					status: 'confirmed',
					name: '潇',
					aliases: ['小潇'],
					firstSeenChapter: 'ch01',
					identity: '渡口摆渡船学徒',
					personality: '嘴上抱怨、手上勤快，怕黑但从不承认。',
					appearance: {
						description: '灰绿色防水外套，袖口总是卷着。',
						anchorFeatures: ['灰绿防水外套', '卷起的袖口'],
						keyColors: {
							hair: '深棕',
							eyes: '琥珀',
							clothing: '灰绿',
						},
					},
					costumes: [{ id: 'base', description: '灰绿防水外套' }],
					expressions: [{ id: 'calm', description: '故作镇定的平静' }],
				},
				{
					id: 'yao',
					status: 'candidate',
					name: '遥',
					aliases: [],
					firstSeenChapter: 'ch03',
					identity: '雾钟堂的后任敲钟人',
					personality: '候选条目：话少，行踪在雾季前后成谜。',
					appearance: {
						description: '候选条目：瘦高，常披一件旧式钟楼斗篷。',
					},
				},
			],
			location: [
				{
					id: 'harbor-dock',
					status: 'confirmed',
					name: '旧港码头',
					firstSeenChapter: 'ch01',
					description:
						'潮湿石阶与锈蚀铁链构成的渔港尽头；晨雾浓重，远处传来低沉雾笛。',
					variants: [
						{ id: 'day', description: '白天：晨雾未散，能见度低。' },
						{ id: 'night', description: '夜晚：琥珀灯箱亮起，雾气贴地。' },
						{ id: 'rain', description: '雨天：石阶湿滑，雾与雨难分。' },
					],
					changes: [
						{
							chapterId: 'ch03',
							field: 'description',
							value: '第 3 章起码头东侧堆起检修用的铜钟零件。',
						},
					],
				},
				{
					id: 'lighthouse',
					status: 'confirmed',
					name: '北角灯塔',
					firstSeenChapter: 'ch01',
					description: '石砌八角塔身，机房常年有铜油气味，登顶可俯瞰整个雾港。',
					variants: [
						{ id: 'day', description: '白天：塔身没入雾中只露灯室。' },
					],
				},
			],
			relation: [
				{
					id: 'rel-lin-xiao',
					status: 'confirmed',
					from: 'lin',
					to: 'xiao',
					firstSeenChapter: 'ch01',
					description: '师徒：凛教潇看潮位与雾灯信号，潇替凛跑码头杂务。',
					changes: [
						{
							chapterId: 'ch02',
							field: 'description',
							value: '第 2 章潇开始独自守夜，师徒转为并肩值守。',
						},
					],
				},
			],
			timeline: [
				{
					id: 'tl-1',
					status: 'confirmed',
					chapterId: 'ch01',
					event: '雾钟在封航前夜第一次喑响，凛发现钟舌被人动过。',
					storyTime: '雾季第一夜',
				},
				{
					id: 'tl-2',
					status: 'confirmed',
					chapterId: 'ch02',
					event:
						'潇独自守夜时捞起因雾迷航的邮差包，里面有一封没有署名的潮汐信。',
					storyTime: '雾季第三夜',
				},
			],
			foreshadowing: [
				{
					id: 'fs-1',
					status: 'confirmed',
					description: '雾钟钟声在封航夜少了一响——钟楼里除了敲钟人还有别人。',
					plantedChapter: 'ch01',
				},
				{
					id: 'fs-2',
					status: 'confirmed',
					description: '潮汐信上的蜡封与灯塔机房的旧铜油气味相同。',
					plantedChapter: 'ch01',
					resolvedChapter: 'ch03',
				},
			],
			style: [
				{
					id: 'watercolor-film',
					status: 'confirmed',
					description:
						'水彩胶片：冷灰蓝与暖琥珀灯光，柔和铅笔线稿配合湿水彩晕染',
					supplement: '雾景留白要多，人物边缘不要硬抠线。',
					references: [
						{
							path: img('style-ref-1'),
							description: '补充参考：雾中灯塔的色温层次',
							assetType: 'scene',
						},
						{
							path: img('style-ref-2'),
							description: '补充参考：水彩人物的光边缘处理',
							assetType: 'sprite',
						},
					],
				},
			],
			glossary: [
				{
					id: 'fog-bell',
					status: 'confirmed',
					original: '雾钟',
					written: '雾钟',
					category: '港口设施',
					note: '港口大雾封航时每隔一刻钟敲响的铜钟。',
				},
				{
					id: 'tide-mail',
					status: 'confirmed',
					original: '潮汐信',
					written: '潮汐信',
					category: '习俗',
					note: '雾季里渡船代送的私信，按潮位表计费。',
				},
			],
		},
		provenance: {
			character: { lin: 'work', xiao: 'work', yao: 'work' },
			location: { 'harbor-dock': 'work', lighthouse: 'work' },
			relation: { 'rel-lin-xiao': 'work' },
			timeline: { 'tl-1': 'work', 'tl-2': 'work' },
			foreshadowing: { 'fs-1': 'work', 'fs-2': 'work' },
			style: { 'watercolor-film': 'work' },
			glossary: { 'fog-bell': 'work', 'tide-mail': 'work' },
		},
		assets,
		registry: {
			formatVersion: 1,
			entries: [],
		},
		registryProvenance: {},
	}
}

function makeSourceData(): {
	chapters: BibleHubSourceChapter[]
	paragraphs: BibleHubSourceParagraph[]
} {
	const chapters: BibleHubSourceChapter[] = [
		{ chapterId: 'ch01', title: '潮汐与灯塔', seq: 1 },
		{ chapterId: 'ch02', title: '海雾中的邮差', seq: 2 },
		{ chapterId: 'ch03', title: '喑哑的雾钟', seq: 3 },
	]
	const bellLines = [
		'雾钟响了三声，渡船不会在这个潮位进港。',
		'雾钟的铜舌在掌心下发凉，像一段被遗忘的潮位。',
		'封航夜里，雾钟每隔一刻钟敲响一次，却在子时少了一响。',
		'他数着雾钟的回声，第四次比第三次短了半拍。',
		'雾钟堂的楼梯转角结着盐霜，脚步声被雾吞掉。',
		'敲钟人只在雾季出现，雾钟一响，全城都知道要封港。',
		'雾钟敲响之前，灯塔的雾灯必须先拨到低档。',
		'她记得雾钟最后一次齐鸣是在十年前的大雾夜。',
	]
	const plainLines = [
		'潮水退下去的时候，码头石阶上的铁链露出一层暗红锈色。',
		'凛把灯箱拨到低档，光晕只在脚边铺开一小圈。',
		'潇把船绳在桩上绕了两圈，嘴里抱怨着雾太大。',
		'邮差包浸了水，信封上的字迹却没有晕开。',
		'灯塔机房里弥漫着铜油和海盐混合的气味。',
		'渡船在雾笛声里离岸，船尾的浪很快合拢。',
		'夜市的灯一盏盏灭下去，雾气贴着地面爬上来。',
		'潮位表上的红线停在封航刻度以下两格。',
		'石阶尽头，有人把一盏防风灯挂在铁链上。',
		'信封没有署名，蜡封是一枚小小的钟形印记。',
		'灯塔的旋梯有一百二十级，潇数过很多遍。',
		'雾港的冬天来得早，第一声雾笛在十月末响起。',
		'守夜人交换班次时只说三句话：潮位、灯档、钟声。',
		'铜表的分针慢了两分钟，凛一直没有去修。',
		'渡口的告示牌上，封航通知被雾气浸得发软。',
		'邮差说，这封信一定要在涨潮之前送到灯塔。',
		'灯塔顶上的灯室转得很慢，像一头困倦的兽。',
		'潇怕黑，但他从不承认，只说夜里风大。',
		'旧港的仓库墙上还留着十年前的潮位刻痕。',
		'大雾封港的第三天，有人看见钟楼里亮着灯。',
		'凛在日志里写下：子时，钟声少了一响。',
		'海风把铁链吹得轻晃，锈屑落在石阶上。',
		'渡船学徒的第一课不是划桨，是听雾。',
		'机房角落堆着检修拆下的铜钟零件，落满灰尘。',
		'雾散之前，谁也不要靠近钟楼的旋梯。',
		'灯塔的光扫过海面，照亮一小片碎银般的浪。',
		'信纸上只有一行字：雾散之前，不要敲响第三声。',
		'守塔人的大衣肘部磨出了补丁，针脚很密。',
		'潮水涨了又退，码头上的足印被一遍遍抹平。',
		'钟楼门轴的油味很新，不像十年没人碰过的样子。',
		'潇把捞上来的邮差包放在灯箱旁边烘干。',
		'铜表敲了三下，和远处的钟声叠在一起。',
		'封航令贴的当晚，渡口没有任何船敢离岸。',
		'雾里最响的不是笛声，是铁链碰在石阶上的轻响。',
		'凛把潮位记到日志最后一行，笔尖顿了顿。',
		'灯塔下的礁石群里，缆绳缠着一只旧浮标。',
		'没有人知道敲钟人的名字，大家都叫他雾钟堂的人。',
	]
	const paragraphs: BibleHubSourceParagraph[] = []
	let bellIndex = 0
	let plainIndex = 0
	let serial = 0
	for (const chapter of chapters) {
		for (let i = 0; i < 15; i += 1) {
			serial += 1
			const useBell = i % 2 === 0 && bellIndex < bellLines.length
			const text = useBell
				? bellLines[bellIndex++ % bellLines.length]
				: plainLines[plainIndex++ % plainLines.length]
			paragraphs.push({
				chapterId: chapter.chapterId,
				paragraphId: `p${String(serial).padStart(4, '0')}`,
				text,
			})
		}
	}
	return { chapters, paragraphs }
}

function makeCanvases(
	workId: string,
): Partial<Record<CanvasSnapshotDto['kind'], CanvasSnapshotDto>> {
	return {
		outline: {
			workId,
			kind: 'outline',
			confirmed: false,
			title: '剧情骨架',
			summary: '共 1 卷 3 章，雾季封港夜为主线。',
			items: [
				{
					itemId: 'out-vol-1',
					kind: 'volume',
					title: '第一卷 · 雾港',
					status: 'ready',
					seq: 1,
				},
				{
					itemId: 'out-ch01',
					kind: 'chapter',
					title: '第 1 章 · 潮汐与灯塔',
					subtitle: '雾钟初响，邮差包入港',
					status: 'ready',
					chapterId: 'ch01',
					seq: 1,
				},
				{
					itemId: 'out-ch02',
					kind: 'chapter',
					title: '第 2 章 · 海雾中的邮差',
					subtitle: '潮汐信与封航令',
					status: 'ready',
					chapterId: 'ch02',
					seq: 2,
				},
				{
					itemId: 'out-ch03',
					kind: 'chapter',
					title: '第 3 章 · 喑哑的雾钟',
					subtitle: '钟楼里的第二个人',
					status: 'draft',
					chapterId: 'ch03',
					seq: 3,
				},
			],
		},
		illustrations: {
			workId,
			kind: 'illustrations',
			confirmed: false,
			title: '插图筛选',
			summary: '原作导入插图 2 张，等待筛选入库。',
			items: [
				{
					itemId: 'ill-item-1',
					kind: 'illustration',
					title: '彩页 · 雾中灯塔远景',
					status: 'pending',
					cachePath: img('canvas-ill-1'),
					selected: true,
				},
				{
					itemId: 'ill-item-2',
					kind: 'illustration',
					title: '插图 · 机房检修',
					status: 'pending',
					cachePath: img('canvas-ill-2'),
					selected: false,
				},
			],
		},
	}
}

function makeConflictProposal(workId: string): Proposal {
	return {
		workId,
		id: 'prop-conflict-lin',
		sessionId: 'sess-archivist-vol01',
		prompt: '根据第 2 章的新情节补充凛的性格侧面。',
		chapterIds: ['ch02'],
		payload: {
			kind: 'bible',
			volumeId: HUB_VOLUME_ID,
			expectedRevision: 'rev-bible-1',
			changes: [
				{
					kind: 'character',
					op: 'update',
					entry: {
						id: 'lin',
						status: 'confirmed',
						name: '凛',
						personality: '外冷内热：雾天会多巡一遍泊位，却说是顺路。',
					},
				},
			],
		},
		status: 'pending',
	}
}

export function createBibleHubFixture(): BibleHubFixture {
	const base = createCrewProjectionFixture()
	const hubAssets = makeHubBibleAssets(HUB_WORK_ID, base.baseTs)
	base.works[HUB_WORK_ID].bibleAssets = hubAssets
	const sources = makeSourceData()
	const extras: BibleHubFixture['extras'] = {
		[HUB_WORK_ID]: {
			bibleRevision: 'rev-bible-1',
			proposals: [makeConflictProposal(HUB_WORK_ID)],
			sourceChapters: sources.chapters,
			sourceParagraphs: sources.paragraphs,
			canvases: makeCanvases(HUB_WORK_ID),
			playerChapters: [
				{
					chapterId: 'ch01',
					title: '潮汐与灯塔',
					published: true,
					progress: 'done',
				},
				{
					chapterId: 'ch02',
					title: '海雾中的邮差',
					published: false,
					progress: 'writing',
				},
				{
					chapterId: 'ch03',
					title: '喑哑的雾钟',
					published: false,
					progress: 'pending',
				},
			],
		},
	}
	return { ...base, extras }
}
