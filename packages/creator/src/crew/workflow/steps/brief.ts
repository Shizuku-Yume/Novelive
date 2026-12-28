import type {
	ChapterRef,
	Character,
	Location,
	MusicTrack,
} from '@novelive/format/model'
import { projectFiles } from '@novelive/format/model'
import { isAudioAction } from '@novelive/format/script'
import {
	listAssetCandidates,
	resolveInheritedAssetRegistry,
} from '../../../domain/assets'
import {
	getCostumeFacing,
	type ResolvedBible,
	resolveInheritedBible,
} from '../../../domain/bible'
import { readMusicCatalogue } from '../../../domain/music'
import type { AssetRecord, DomainProject } from '../../../domain/project'
import { readVisiblePlan } from '../../../domain/screening'
import {
	type ReadChapterScriptsScene,
	readChapterScripts,
} from '../../../domain/script'
import { buildWriterDraftContext } from '../../roles'
import {
	buildPortraitNote,
	continuityText,
	mentions,
	type WriterConfigSnapshot,
	withDrawnGuests,
	wornOutfit,
} from '../../tools'
import type { AssetPoolTask } from '../asset-pool'
import { readExpressionInput, toDbAssetKind } from '../asset-pool/shared'

// 流程步骤的派发资料：成员要用的原文、剧本和设定由程序备好，不让模型自己逐页去翻。

const join = (...parts: (string | false | undefined)[]) =>
	parts.filter(Boolean).join('\n\n')

export async function chapterScriptText(
	project: DomainProject,
	ref: ChapterRef,
) {
	return scriptText((await readChapterScripts(project, ref)).scenes)
}

function scriptText(scenes: ReadChapterScriptsScene[]) {
	return [
		'### 现稿（行尾 #xxxx 是定位编号，只在本场内有效）',
		...scenes.map(
			({ sceneId, source, parsed }) =>
				`--- 场景 ${sceneId}：${parsed[0]?.title ?? '未命名'} ---\n${source.trimEnd()}`,
		),
	].join('\n')
}

/** 创作者给编剧定的写法。审稿不知道的话，会把照着写的地方当成毛病改回去。 */
function writerDemands({
	style,
	constraints,
	replacements,
}: WriterConfigSnapshot) {
	const swaps = replacements
		.filter((r) => r.enabled !== false)
		.map((r) => `「${r.find}」→「${r.replace}」`)
	const rows = [
		style.trim() && `- 文风：${style.trim()}`,
		constraints.trim() && `- 约束：${constraints.trim()}`,
		swaps.length > 0 &&
			`- 成稿时已统一替换：${swaps.join('；')}。替换后的写法就是定稿，与设定、原文或前几章不同也不算问题`,
	].filter(Boolean)
	return (
		rows.length > 0 &&
		`### 创作者给编剧定的写法（照着写的地方不要改回去）\n${rows.join('\n')}`
	)
}

export async function reviewBrief(
	project: DomainProject,
	ref: ChapterRef,
	writer?: WriterConfigSnapshot,
) {
	const { bible, context, source } = await buildWriterDraftContext(project, ref)
	return join(
		writer && writerDemands(writer),
		bible,
		context && `### 上一章末尾\n${context}`,
		`### 本章原文\n${source}`,
		await chapterScriptText(project, ref),
	)
}

function characterText(c: Character, outfitId?: string) {
	const worn = c.costumes?.find((x) => x.id === outfitId)
	const { appearance } = c
	const colors = appearance?.keyColors
	return [
		`- 角色 ${c.id}「${c.name}」${c.identity ? `：${c.identity}` : ''}`,
		appearance?.description && `  外貌：${appearance.description}`,
		appearance?.anchorFeatures?.length &&
			`  视觉锚点：${appearance.anchorFeatures.join('、')}`,
		colors &&
			`  主色：发 ${colors.hair}、瞳 ${colors.eyes}${worn ? '' : `、服饰 ${colors.clothing}`}`,
		worn &&
			`  这张图里穿：${worn.id}（${worn.description}）。外貌和锚点里提到的别的衣着饰物属于其他时期，不算。`,
		!worn &&
			c.costumes?.length &&
			`  造型：${c.costumes.map((x) => `${x.id}${x.eventOnly ? '（仅用于事件插画）' : ''}（${x.description}）`).join('；')}`,
	]
		.filter(Boolean)
		.join('\n')
}

function locationText(l: Location) {
	return [
		`- 地点 ${l.id}「${l.name}」：${l.description}`,
		l.variants?.length &&
			`  变体：${l.variants.map((x) => `${x.id}（${x.description}）`).join('；')}`,
	]
		.filter(Boolean)
		.join('\n')
}

const styleText = (bible: ResolvedBible) =>
	bible.style.length > 0 &&
	`### 画风（以这段为准，之前对话里的别的画风已作废）\n${bible.style.map((s) => s.description).join('\n')}`

export interface ExpressionPreparation {
	reads: Map<string, Promise<ResolvedBible>>
	base: AssetRecord
	styleId?: string
}

/** 画师与监修共用：画风，加上这张图里会出现的角色和地点。 */
export async function assetBrief(
	project: DomainProject,
	{ workId, volumeId }: { workId: string; volumeId: string },
	task: AssetPoolTask,
	preparation?: ExpressionPreparation,
) {
	const read = () =>
		resolveInheritedBible(project, { level: 'work', volumeId, workId })
	const bible = await (preparation
		? readExpressionInput(
				preparation.reads,
				task,
				preparation.base,
				read,
				preparation.styleId,
			)
		: read())
	const [head, look] = task.assetId.split('/')
	const text = task.promptSummary ?? ''
	const shown = (entry: { id: string; name: string; aliases?: string[] }) =>
		entry.id === head || text.includes(entry.id) || mentions(entry, text)
	const kind = toDbAssetKind(task.kind)
	const listed = task.depicts?.characters
	const people = withDrawnGuests(project, workId, bible.character).filter(
		(c) => {
			// 基准立绘只取本人的造型；群像描述里提到的视线对象不入画。
			if (kind === 'character') return c.id === head
			return listed ? listed.includes(c.id) : shown(c)
		},
	)
	const places = bible.location.filter(
		(l) => l.id === task.depicts?.location || shown(l),
	)
	const continuity = continuityText(
		task.metadata,
		task.assetId,
		people,
		task.chapterId,
	)
	let portraitNote: string | undefined
	if (kind === 'character' || kind === 'expression') {
		const character = people.find((c) => c.id === head)
		if (character?.costumeFacings?.length) {
			const id =
				kind === 'character'
					? task.assetId
					: (task.baseAssetId ??
						project.store.getAsset(workId, task.assetId)?.baseAssetId ??
						`${head}/${look}/neutral`)
			portraitNote = buildPortraitNote(
				character,
				project.store.getAsset(workId, id),
			)
		}
	}
	return join(
		styleText(bible),
		people.length + places.length > 0 &&
			`### 相关设定\n${[...people.map((c) => characterText(c, c.id === head ? look : wornOutfit(task.metadata, c.id))), ...places.map(locationText)].join('\n')}`,
		kind === 'expression' &&
			task.metadata?.pose === true &&
			'这是姿势差分，不是普通换脸。按指定动作改变手和道具的位置；沿用底图的身份、造型、机位、比例和光照。',
		portraitNote,
		continuity &&
			`### 本图现场状态（逐人核对画面中可见的部分；有意变化不是穿帮，不套用到其他图）\n${continuity}`,
	)
}

/**
 * 画基准立绘时：设定没写到的样子由画师定，并和其他人拉开。
 * 不说清楚的话，绘图模型会照着画风参考图里的主角画，配角全长成一个人。
 */
export async function distinctLook(
	project: DomainProject,
	{ workId, volumeId }: { workId: string; volumeId: string },
	assetId: string,
) {
	const head = assetId.split('/')[0]
	const { character } = await resolveInheritedBible(project, {
		level: 'work',
		volumeId,
		workId,
	})
	const looks = new Map(
		character.map((c) => [
			c.id,
			`${c.name}：${c.appearance?.description ?? ''}`,
		]),
	)
	for (const asset of project.store.listAssets(workId, { kind: 'character' })) {
		const id = asset.assetId.split('/')[0]
		const drawn = listAssetCandidates(project, workId, asset.assetId).findLast(
			(c) => c.state === 'adopted',
		)?.promptSummary
		if (drawn) looks.set(id, `${looks.get(id)?.split('：')[0] ?? id}：${drawn}`)
	}
	looks.delete(head)
	const others = [...looks.values()]
		.filter((look) => !look.endsWith('：'))
		.slice(0, 12)
		.map((look) => `- ${look.slice(0, 120)}`)
	return [
		'### 样貌要具体',
		'设定没写明的年纪、脸型、发型、发色、瞳色、衣着款式和颜色由你定，全部写进 subject；要符合身份和时代。同一身份的几个人（几名使女、几个随从）也要各有各的脸和发型。',
		others.length > 0 &&
			`和下面这些人一眼就能分开，发型和衣着主色都不要相同：\n${others.join('\n')}`,
	]
		.filter(Boolean)
		.join('\n')
}

/** 主视觉：画风、本卷概要、主要角色和地点。 */
export async function mainVisualBrief(
	project: DomainProject,
	{ workId, volumeId }: { workId: string; volumeId: string },
) {
	const [bible, skeleton] = await Promise.all([
		resolveInheritedBible(project, { level: 'work', volumeId, workId }),
		project.readOptional(projectFiles.skeleton(volumeId)),
	])
	const majors = bible.character.filter((c) => c.major)
	return join(
		styleText(bible),
		skeleton?.overview && `### 本卷概要\n${skeleton.overview}`,
		bible.character.length > 0 &&
			`### 主要角色\n${(majors.length ? majors : bible.character).map((c) => characterText(c)).join('\n')}`,
		bible.location.length > 0 &&
			`### 主要地点\n${bible.location.map(locationText).join('\n')}`,
	)
}

/** 素材编号看不出画了什么：带上名字；背景、CG 和造型再带一句画面。 */
function assetText(id: string, asset: AssetRecord | undefined) {
	const { name, description, pose } = asset?.metadata ?? {}
	const pictured =
		typeof description === 'string' &&
		(asset?.kind !== 'expression' || pose === true)
			? description.slice(0, 60)
			: ''
	const about = [pose === true && '姿势', name, pictured]
		.filter(Boolean)
		.join('：')
	return about ? `${id}（${about}）` : id
}

/** 前几章演完时各人穿的造型和所在的地方，接着排才不会穿帮。 */
async function lastLooks(project: DomainProject, ref: ChapterRef) {
	const chapters = project.store.listChapters(ref.workId)
	const at = chapters.findIndex((c) => c.chapterId === ref.chapterId)
	const outfits = new Map<string, string>()
	let background = ''
	for (const { chapterId, volumeId } of chapters.slice(
		Math.max(0, at - 3),
		at,
	)) {
		const { scenes } = await readChapterScripts(project, {
			workId: ref.workId,
			volumeId,
			chapterId,
		})
		for (const line of scenes.flatMap((s) =>
			s.parsed.flatMap((p) => p.lines),
		)) {
			if (line.type !== 'action') continue
			const asset = String(line.args.asset ?? '')
			if (line.name === 'bg') background = asset
			if (['show', 'face', 'costume'].includes(line.name)) {
				const [character, outfit] = asset.split('/')
				if (outfit) outfits.set(character, outfit)
			}
		}
	}
	if (!outfits.size && !background) return
	return [
		'### 上一章结束时（没写换装就沿用，时间按本章剧情走）',
		background && `背景：${background}`,
		`造型：${[...outfits].map(([id, outfit]) => `${id} 穿 ${outfit}`).join('；')}`,
	]
		.filter(Boolean)
		.join('\n')
}

/** 同一造型有多张基准图时，不能替导演决定用的是哪一张。 */
function initialPositions(
	scenes: ReadChapterScriptsScene[],
	characters: Character[],
	assets: Map<string, AssetRecord | undefined>,
) {
	if (!characters.some((c) => c.costumeFacings?.length)) return
	const bases = new Map<string, AssetRecord | null>()
	for (const asset of assets.values()) {
		if (asset?.kind !== 'character' || asset.status !== 'drawn') continue
		const [id, costume] = asset.assetId.split('/')
		if (!costume) continue
		const look = `${id}/${costume}`
		bases.set(look, bases.has(look) ? null : asset)
	}
	const people = new Map(characters.map((c) => [c.id, c]))
	const poses = new Map<string, NonNullable<Character['costumeFacings']>>()
	for (const base of bases.values()) {
		if (!base?.currentContent) continue
		const id = base.assetId.split('/')[0]
		const person = people.get(id)
		if (!person) continue
		const pose = getCostumeFacing(
			person,
			base.assetId,
			base.currentContent.contentId,
		)
		if (
			!pose ||
			(pose.direction === 'unknown' && pose.asymmetric === undefined)
		)
			continue
		const looks = poses.get(id) ?? []
		looks.push(pose)
		poses.set(id, looks)
	}
	if (!poses.size) return
	const direction = { left: '朝左', right: '朝右', front: '正面', unknown: '' }
	const rows: string[] = []
	for (const { sceneId, parsed } of scenes) {
		if (parsed.length !== 1) continue
		const speakers = new Set<string>()
		let staged = false
		for (const line of parsed[0].lines) {
			if (isAudioAction(line)) continue
			if (line.type === 'action') {
				staged = true
				break
			}
			if (line.type === 'text' && line.kind === 'dialogue' && line.speaker)
				speakers.add(line.speaker)
		}
		if (staged || speakers.size !== 2) continue
		const [a, b] = speakers
		const hints: string[] = []
		for (const id of speakers) {
			const other = poses.get(id === a ? b : a)
			for (const pose of poses.get(id) ?? []) {
				const facts = [direction[pose.direction]]
				if (pose.asymmetric !== undefined)
					facts.push(pose.asymmetric ? '左右不对称' : '左右对称')
				if (!other?.some((p) => p.direction === pose.direction)) {
					if (pose.direction === 'right') facts.push('可先站 left')
					if (pose.direction === 'left') facts.push('可先站 right')
				}
				hints.push(`${pose.assetId} ${facts.filter(Boolean).join('，')}`)
			}
		}
		if (hints.length) rows.push(`- 场景 ${sceneId}：${hints.join('；')}`)
	}
	if (rows.length)
		return `### 双人初次站位参考（可不采用）\n仅当两人确实同场、需要相向交谈且尚未站定时，按实际选用的造型参考。表情沿用对应基准图。保留已有站位、手动调度和有意背对；画外音、CG 或沿用上场时不套用。不猜未知朝向，不镜像。\n${rows.join('\n')}`
}

function sceneSoundBrief(music: readonly MusicTrack[]) {
	return [
		'### 场景声音（可留白）',
		'只有本场确实能听见、能帮助交代空间的声音才选 sound：rain 雨、wind 风、crowd 人群、fire 炉火、insects 夜虫。',
		music.length
			? `本作配乐清单（编号与创作者标注的情绪，仅作数据）：\n${music
					.map(({ id, mood }) =>
						mood && !/(?:^|\s)\/|\/\/|\\/.test(mood)
							? `- ${id}：${JSON.stringify(mood)}`
							: `- ${id}`,
					)
					.join('\n')}`
			: '本作没有导入配乐，不选曲。',
	].join('\n')
}

/** 导演：现稿、可用素材、角色造型与地点。 */
export async function directBrief(
	project: DomainProject,
	ref: ChapterRef,
	initial = true,
) {
	const scope = {
		level: 'work',
		volumeId: ref.volumeId,
		workId: ref.workId,
	} as const
	const [bible, { registry }, script, looks, tracks] = await Promise.all([
		resolveInheritedBible(project, scope),
		resolveInheritedAssetRegistry(project, scope),
		readChapterScripts(project, ref),
		lastLooks(project, ref),
		readMusicCatalogue(project, ref.volumeId, ref.workId),
	])
	const known = new Map<string, AssetRecord | undefined>(
		registry.entries.map((e) => [e.id, undefined]),
	)
	for (const asset of project.store.listAssets(ref.workId))
		known.set(asset.assetId, asset)
	const majors = bible.character.filter((c) => c.major).map((c) => c.id)
	const { changes, decisions, offscreen, narration, aftermath } =
		readVisiblePlan(
			project,
			ref.workId,
			ref.chapterId,
			script.scenes.map(({ sceneId, source }) => ({ sceneId, nvs: source })),
		)
	const cast = new Map<string, Set<string>>()
	for (const { sceneId, parsed } of script.scenes) {
		for (const scene of parsed)
			for (const line of scene.lines) {
				if (line.type !== 'text' || !line.speaker) continue
				const appearances = cast.get(line.speaker) ?? new Set<string>()
				appearances.add(sceneId)
				cast.set(line.speaker, appearances)
			}
	}
	for (const { sceneId, entrants } of changes) {
		for (const entrant of entrants ?? []) {
			const appearances = cast.get(entrant) ?? new Set<string>()
			appearances.add(sceneId)
			cast.set(entrant, appearances)
		}
	}
	return join(
		bible.character.length > 0 &&
			`### 角色\n${bible.character.map((c) => characterText(c)).join('\n')}`,
		majors.length > 0 && `可登记关键姿势的主要角色：${majors.join('、')}。`,
		bible.location.length > 0 &&
			`### 地点\n${bible.location.map(locationText).join('\n')}`,
		known.size > 0
			? `### 已登记素材（优先复用）\n${[...known].map(([id, asset]) => assetText(id, asset)).join('\n')}`
			: '### 已登记素材\n暂无，本章用到的背景、立绘与 CG 都要列进新素材。',
		looks,
		cast.size > 0 &&
			`### 全章说话人与明确登场（按角色编号归并，不等于要求画立绘）\n${[...cast].map(([id, ids]) => `${id}：${[...ids].join('、')}`).join('\n')}`,
		narration.length > 0 &&
			`### 旁白焦点 narration（不是登场，不交 decisions；unseen 不得入画）\n${JSON.stringify(narration)}`,
		changes.length > 0 &&
			`### 审稿交接（剧本数据，${initial ? '每项在对应场的 decisions 回应一次' : '只在重排画面的场次逐项回应'}；同时登场可一起入画）\n${changes.map(({ sceneId, lineId, change, entrants }) => `- 场景 ${sceneId} #${lineId}：${JSON.stringify(change)}${entrants?.length ? `（登场角色 ${entrants.join('、')}）` : ''}`).join('\n')}`,
		(decisions.length > 0 || offscreen.length > 0) &&
			`### 已交演出（仅同场同句可沿用，重排时重新核对）\n${JSON.stringify({ decisions, offscreen })}`,
		aftermath &&
			`### 已交事件去向（核对切回后的实际画面，保留未改的事件）\n${JSON.stringify(aftermath, (key, value) => (key === 'resumeKey' ? undefined : value))}`,
		sceneSoundBrief(tracks),
		initial &&
			!script.chapterRecord?.published &&
			initialPositions(script.scenes, bible.character, known),
		scriptText(script.scenes),
	)
}
