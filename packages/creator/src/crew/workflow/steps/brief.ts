import type { ChapterRef, Character, Location } from '@novelive/format/model'
import { projectFiles } from '@novelive/format/model'
import {
	listAssetCandidates,
	resolveInheritedAssetRegistry,
} from '../../../domain/assets'
import {
	type ResolvedBible,
	resolveInheritedBible,
} from '../../../domain/bible'
import type { AssetRecord, DomainProject } from '../../../domain/project'
import { readChapterScripts } from '../../../domain/script'
import { buildWriterDraftContext } from '../../roles'
import {
	mentions,
	type WriterConfigSnapshot,
	withDrawnGuests,
	wornOutfit,
} from '../../tools'
import type { AssetPoolTask } from '../asset-pool'

// 流程步骤的派发资料：成员要用的原文、剧本和设定由程序备好，不让模型自己逐页去翻。

const join = (...parts: (string | false | undefined)[]) =>
	parts.filter(Boolean).join('\n\n')

export async function chapterScriptText(
	project: DomainProject,
	ref: ChapterRef,
) {
	const { scenes } = await readChapterScripts(project, ref)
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
			`  造型：${c.costumes.map((x) => `${x.id}（${x.description}）`).join('；')}`,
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

/** 画师与监修共用：画风，加上这张图里会出现的角色和地点。 */
export async function assetBrief(
	project: DomainProject,
	{ workId, volumeId }: { workId: string; volumeId: string },
	task: Pick<
		AssetPoolTask,
		'assetId' | 'promptSummary' | 'depicts' | 'metadata'
	>,
) {
	const bible = await resolveInheritedBible(project, {
		level: 'work',
		volumeId,
		workId,
	})
	const [head, look] = task.assetId.split('/')
	const text = task.promptSummary ?? ''
	const shown = (entry: { id: string; name: string; aliases?: string[] }) =>
		entry.id === head || text.includes(entry.id) || mentions(entry, text)
	const listed = task.depicts?.characters
	const people = withDrawnGuests(project, workId, bible.character).filter(
		(c) => (listed ? listed.includes(c.id) : shown(c)),
	)
	const places = bible.location.filter(
		(l) => l.id === task.depicts?.location || shown(l),
	)
	return join(
		styleText(bible),
		people.length + places.length > 0 &&
			`### 相关设定\n${[...people.map((c) => characterText(c, c.id === head ? look : wornOutfit(task.metadata, c.id))), ...places.map(locationText)].join('\n')}`,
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
	const { name, description } = asset?.metadata ?? {}
	const pictured =
		typeof description === 'string' && asset?.kind !== 'expression'
			? description.slice(0, 60)
			: ''
	const about = [name, pictured].filter(Boolean).join('：')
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

/** 导演：现稿、可用素材、角色造型与地点。 */
export async function directBrief(project: DomainProject, ref: ChapterRef) {
	const scope = {
		level: 'work',
		volumeId: ref.volumeId,
		workId: ref.workId,
	} as const
	const [bible, { registry }, script, looks] = await Promise.all([
		resolveInheritedBible(project, scope),
		resolveInheritedAssetRegistry(project, scope),
		chapterScriptText(project, ref),
		lastLooks(project, ref),
	])
	const known = new Map<string, AssetRecord | undefined>(
		registry.entries.map((e) => [e.id, undefined]),
	)
	for (const asset of project.store.listAssets(ref.workId))
		known.set(asset.assetId, asset)
	return join(
		bible.character.length > 0 &&
			`### 角色\n${bible.character.map((c) => characterText(c)).join('\n')}`,
		bible.location.length > 0 &&
			`### 地点\n${bible.location.map(locationText).join('\n')}`,
		known.size > 0
			? `### 已登记素材（优先复用）\n${[...known].map(([id, asset]) => assetText(id, asset)).join('\n')}`
			: '### 已登记素材\n暂无，本章用到的背景、立绘与 CG 都要列进新素材。',
		looks,
		script,
	)
}
