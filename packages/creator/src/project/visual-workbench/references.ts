import { randomUUID } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { formatVersion, projectFiles } from '@novelive/format/model'
import sharp from 'sharp'
import { readImportWizard } from '../../import/wizard'
import {
	type IllustrationCropIndex,
	readIllustrationCropIndex,
} from '../../import/wizard/illustration-crops'
import type { ArtBible } from '../../pipeline/art'
import type { Project } from '../index'
import { isCardFinal } from './index'

/**
 * 视觉设定工作台的角色参考图操作（任务 08；规格「视觉设定工作台 · 角色卡」：
 * 全身和脸部参考的换一张 / 删除 / 上传）。
 *
 * 持久真相分两层：
 * - 裁切索引 `source/imports/illustrations/crops/index.json`（03 落地）是
 *   插图裁切流水线的完整产出——每张插图里识别出的每个角色各有一条全身框
 *   和脸框的裁图记录（sightings 全量保留，不止最终当选的那对）。「换一张」
 *   的候选池就是它，且故意不限本角色：多人插图拆错时，创作者必须把别的
 *   角色名下的裁图挪过来。
 * - 设定集角色条目的 `references` 是出图消费的事实：`references[0]` 恒为
 *   全身参考（pipeline/art/drawing.ts 的 identity reference 契约），脸部
 *   参考跟在其后。本模块维护的正是这份有序数组——换槽位只替换该槽位的
 *   条目，其余原样保留（创作者上传、历史继承的参考不因插图操作丢失）。
 *
 * 定稿的角色卡拒绝一切参考变更（invalid_config「已定稿，先改回草稿」）：
 * 定稿语义是「这张卡批准开工」，静默换掉身份参考会让已画好的图与新参考
 * 不一致——创作者必须先改回草稿，让受影响的图按过期流程走。
 */

/** 换一张/删除/上传操作的槽位：全身或脸部。 */
export type ReferenceSlot = 'full' | 'face'

/** 列出裁图时的一张可选裁图（listCharacterCrops 的输出行）。 */
export type CharacterCropItem = {
	cropId: string
	characterId: string
	characterName: string
	slot: ReferenceSlot
	illustrationId: string
	illustrationLabel: string
	multiPerson: boolean
	/** 工程内裁图文件路径（会话层重写成可服务的缓存副本路径后出网）。 */
	cachePath: string
}

function fail(code: 'invalid_config' | 'not_found', message: string): never {
	throw { code, message }
}

function guardDraft(project: Project, workId: string, characterId: string) {
	if (isCardFinal(project, workId, characterId))
		fail('invalid_config', '已定稿，先改回草稿')
}

/**
 * 裁切索引的 sighting 展开成可选裁图行：每张插图 × 每个被识别角色 ×
 * （全身、脸部）各一条。cropId 稳定（插图 id + 角色 id + 槽位），
 * setCharacterReference 按它回查同一份索引。
 */
function expandCrops(
	index: IllustrationCropIndex,
	names: Map<string, string>,
	labels: Map<string, string>,
): CharacterCropItem[] {
	const crops: CharacterCropItem[] = []
	for (const illustration of index.illustrations) {
		const distinct = new Set(
			illustration.sightings.map((sighting) => sighting.characterId),
		)
		const multiPerson = distinct.size > 1
		for (const sighting of illustration.sightings) {
			for (const slot of ['full', 'face'] as const) {
				crops.push({
					cropId: `${illustration.id}:${sighting.characterId}:${slot}`,
					characterId: sighting.characterId,
					characterName:
						names.get(sighting.characterId) ?? sighting.characterId,
					slot,
					illustrationId: illustration.id,
					illustrationLabel: labels.get(illustration.id) ?? illustration.id,
					multiPerson,
					cachePath:
						slot === 'full' ? sighting.bodyCropPath : sighting.faceCropPath,
				})
			}
		}
	}
	return crops
}

async function illustrationLabels(
	project: Project,
): Promise<Map<string, string>> {
	const labels = new Map<string, string>()
	try {
		const wizard = await readImportWizard(project)
		for (const illustration of wizard.illustrations) {
			// 插图 id 即 illustration-N（导入顺序）；界面标签给创作者看的
			// 是位置语义（第几卷第几章），缺失时退回 id。
			const parts: string[] = []
			if (illustration.volume) parts.push(`第${illustration.volume}卷`)
			if (illustration.chapter) parts.push(`第${illustration.chapter}章`)
			labels.set(
				illustration.id,
				parts.length ? parts.join(' ') : illustration.id,
			)
		}
	} catch {
		// 导入报告缺失/损坏不阻断裁图列表：标签退回插图 id。
	}
	return labels
}

/**
 * 列出插图裁切索引里的全部可选裁图；`characterId` 提供时只列该角色的。
 * 没有跑过裁切（或索引缺失）时返回空数组——不是错误：没有插图的作品、
 * 裁切失败降级都是合法状态，界面按空态渲染。
 */
export async function listCharacterCrops(
	project: Project,
	characters: readonly { id: string; name: string }[],
	characterId?: string,
): Promise<CharacterCropItem[]> {
	const index = await readIllustrationCropIndex(project)
	if (!index) return []
	const names = new Map(characters.map((c) => [c.id, c.name]))
	const labels = await illustrationLabels(project)
	const crops = expandCrops(index, names, labels)
	return characterId === undefined
		? crops
		: crops.filter((crop) => crop.characterId === characterId)
}

/**
 * 解析 references 的有序数组（出图契约：`references[0]` 恒为全身、脸部
 * 第二、其余其后）。按 description 前缀识别槽位——03 的写入路径用
 * 「全身参考（…）」「脸部参考（…）」，上传/换一张沿用同一前缀，识别与
 * 写入同源，不依赖位置启发。
 */
export function slotOf(description: string): ReferenceSlot | undefined {
	// 写入格式是「<来源> · 全身参考」（识别信息前置，V-02）；旧工程与旧
	// 磁带里的「全身参考（…）」持久条目不迁移——两种格式都识别为同一
	// 槽位，写入端只产生新格式。新格式锚定后缀（· 全身参考$）而非子串：
	// 杂项/历史自定义描述只要含这几个字就会被归槽，后缀锚定把匹配面
	// 收窄到写入端真正产生的形状。
	if (description.startsWith('全身参考') || description.endsWith('· 全身参考'))
		return 'full'
	if (description.startsWith('脸部参考') || description.endsWith('· 脸部参考'))
		return 'face'
	return undefined
}

type ReferenceEntry = { path: string; description: string }

/**
 * 把一条新参考装进角色的 references 数组：替换同槽位条目，保持
 * 「全身在前、脸部第二、其余随后」的出图契约顺序。目标槽位原本没有
 * 条目时按契约位置插入（全身在最前，脸部在全身之后）；另一条槽位
 * 与所有无槽位条目（上传的杂项参考、历史继承）原样保留相对顺序。
 */
export function installReference(
	references: readonly ReferenceEntry[],
	slot: ReferenceSlot,
	entry: ReferenceEntry,
): ReferenceEntry[] {
	const rest = references.filter(
		(reference) => slotOf(reference.description) !== slot,
	)
	if (slot === 'full') return [entry, ...rest]
	// face：插到全身条目（若有）之后、其余条目之前。
	const full = rest.filter(
		(reference) => slotOf(reference.description) === 'full',
	)
	const others = rest.filter(
		(reference) => slotOf(reference.description) !== 'full',
	)
	return [...full, entry, ...others]
}

/** 删除一个槽位的参考条目；其余原样保留。 */
export function removeReference(
	references: readonly ReferenceEntry[],
	slot: ReferenceSlot,
): ReferenceEntry[] {
	return references.filter(
		(reference) => slotOf(reference.description) !== slot,
	)
}

/**
 * 把更新后的角色条目写回设定集——与 03 同一条路径（session.ts 的
 * writeCropReferences）：角色按 id 分文件持久化在系列层级，文件里是
 * 整个条目的单元素数组，重写即写回该角色的完整条目。
 */
async function writeCharacterEntry(
	project: Project,
	characterId: string,
	entry: ArtBible['characters'][number],
) {
	const file = projectFiles.character({ level: 'series' }, characterId)
	await project.write(file, { formatVersion, entries: [entry] })
}

async function readCharacterEntry(
	project: Project,
	characterId: string,
): Promise<ArtBible['characters'][number] | undefined> {
	const file = projectFiles.character({ level: 'series' }, characterId)
	try {
		const document = await project.read(file)
		return document.entries.find((entry) => entry.id === characterId) as
			| ArtBible['characters'][number]
			| undefined
	} catch {
		return undefined
	}
}

/**
 * 「换一张」：把裁切索引里的一张裁图（可以是其他角色名下的——多人插图
 * 拆错的修正入口）装成该角色的全身/脸部参考。裁图文件不复制：索引的
 * 裁图文件本身是持久真相，references 只持指针（与 03 的写入路径一致
 * ——bodyCropPath/faceCropPath 直接进 references，从不复制）。
 *
 * 返回该角色更新后的完整 references 数组（bible.get 同一形状）。
 */
export async function setCharacterReference(
	project: Project,
	workId: string,
	characterId: string,
	slot: ReferenceSlot,
	cropId: string,
): Promise<ReferenceEntry[]> {
	guardDraft(project, workId, characterId)
	const index = await readIllustrationCropIndex(project)
	const match = index
		? expandCrops(index, new Map(), new Map()).find(
				(crop) => crop.cropId === cropId,
			)
		: undefined
	if (!match) fail('invalid_config', '这张裁图不存在，请刷新后重试')
	const character = await readCharacterEntry(project, characterId)
	if (!character) fail('not_found', '这个角色不在设定集里')
	const slotLabel = slot === 'full' ? '全身参考' : '脸部参考'
	const entry: ReferenceEntry = {
		path: match.cachePath,
		// 识别信息前置（V-02）：槽位 caption 宽有限，插图编号必须在
		// 省略号之前，「插图 N · 全身参考」式的可见前缀才带区分信息。
		description: `${match.illustrationId} · ${slotLabel}`,
	}
	const references = installReference(character.references ?? [], slot, entry)
	await writeCharacterEntry(project, characterId, {
		...character,
		references,
	})
	return references
}

/**
 * 删除该角色的全身/脸部参考条目。只动该角色自己的 references 数组——
 * 裁图文件与其他角色的引用不受影响（多人插图拆给多个角色时同一裁图
 * 可能被多方引用；文件清理由裁切重跑的整索引重写负责，不在这里做）。
 */
export async function removeCharacterReference(
	project: Project,
	workId: string,
	characterId: string,
	slot: ReferenceSlot,
): Promise<ReferenceEntry[]> {
	guardDraft(project, workId, characterId)
	const character = await readCharacterEntry(project, characterId)
	if (!character) fail('not_found', '这个角色不在设定集里')
	const references = removeReference(character.references ?? [], slot)
	await writeCharacterEntry(project, characterId, {
		...character,
		references,
	})
	return references
}

/**
 * 上传一张图作为全身/脸部参考：sharp 解码校验（不是图片一律
 * invalid_config，绝不写半个文件进工程），归一化为 PNG 复制进工程
 * `source/references/` 区（与向导参考图同一存放区），description 标
 * 「上传」+ 槽位前缀（槽位识别与 03 同源）。
 */
export async function uploadCharacterReference(
	project: Project,
	workId: string,
	characterId: string,
	slot: ReferenceSlot,
	sourcePath: string,
): Promise<ReferenceEntry[]> {
	guardDraft(project, workId, characterId)
	const character = await readCharacterEntry(project, characterId)
	if (!character) fail('not_found', '这个角色不在设定集里')
	let png: Buffer
	try {
		const bytes = await readFile(sourcePath)
		png = await sharp(bytes, { limitInputPixels: 64_000_000 })
			.rotate()
			.resize({
				width: 2048,
				height: 2048,
				fit: 'inside',
				withoutEnlargement: true,
			})
			.png()
			.toBuffer()
	} catch {
		fail('invalid_config', '这个文件不是可解码的图片')
	}
	const path = `source/references/upload-${randomUUID().replaceAll('-', '').slice(0, 12)}.png`
	await project.writeFile(path, png)
	const slotLabel = slot === 'full' ? '全身参考' : '脸部参考'
	const entry: ReferenceEntry = {
		path,
		description: `创作者上传 · ${slotLabel}`,
	}
	const references = installReference(character.references ?? [], slot, entry)
	await writeCharacterEntry(project, characterId, {
		...character,
		references,
	})
	return references
}
