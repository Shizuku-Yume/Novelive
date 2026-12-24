import type { Character, Location } from '@novelive/format/model'
import { originalFigure, readOriginal } from '../../../domain/illustrations'
import type { DomainProject } from '../../../domain/project'
import {
	defaultAssetFilePath,
	readOptionalProjectBytes,
	resolveLocationBaseAssetId,
} from './helpers'
import type { ArtPaintReference } from './types'

const MAX_DEPICTED = 4

/** 全名里的任一段也算提到：设定写「莱因哈鲁特·范·阿斯特雷亚」，画面说明常只写前半。 */
export function mentions(
	{ name, aliases = [] }: { name: string; aliases?: readonly string[] },
	text: string,
) {
	return [name, ...aliases]
		.flatMap((full) => [
			full,
			...full.split(/[·・\s]+/u).filter((part) => [...part].length > 1),
		])
		.some((part) => part && text.includes(part))
}

/** 导演随手登记的配角没有设定条目，但立绘画过、定过稿：样子以立绘为准。 */
export function withDrawnGuests(
	project: DomainProject,
	workId: string,
	characters: readonly Character[],
): Character[] {
	const known = new Set(characters.map((c) => c.id))
	const guests: Character[] = []
	for (const asset of project.store.listAssets(workId, { kind: 'character' })) {
		const id = asset.assetId.split('/')[0]
		if (known.has(id) || asset.baseAssetId || !asset.currentContent) continue
		known.add(id)
		const { name, description } = asset.metadata ?? {}
		guests.push({
			id,
			name: String(name ?? id),
			aliases: [],
			status: 'confirmed',
			...(description
				? { appearance: { description: String(description) } }
				: {}),
		})
	}
	return [...characters, ...guests]
}

/** 画面里有谁：导演列了名单就用名单，没列才按画面说明里的名字认。 */
export function depictedCharacters(
	characters: readonly Character[],
	listed: readonly string[] | undefined,
	text: string,
) {
	return characters
		.filter((c) => (listed ? listed.includes(c.id) : mentions(c, text)))
		.sort((a, b) => Number(b.major ?? false) - Number(a.major ?? false))
		.slice(0, MAX_DEPICTED)
}

/** 事件图登记时记下的造型：画的那一刻这个人穿的是哪套。 */
export const wornOutfit = (
	metadata: Readonly<Record<string, unknown>> | undefined,
	characterId: string,
) => (metadata?.outfits as Record<string, string> | undefined)?.[characterId]

export const wornLooks = (
	metadata: Readonly<Record<string, unknown>> | undefined,
	characters: readonly Character[],
) =>
	characters.flatMap(({ id, name, costumes }) => {
		const worn = wornOutfit(metadata, id)
		const look = costumes?.find((x) => x.id === worn)?.description
		return look ? [{ name, look }] : []
	})

/** 角色长什么样：已定稿的立绘优先，其次创作者给的参考，最后是原书插图里的原画。 */
export async function designReference(
	project: DomainProject,
	workId: string,
	character: Character,
	/** `redesign`：正在画这个角色的造型，不拿旧立绘当参考。 */
	options: { outfitId?: string; redesign?: boolean } = {},
): Promise<ArtPaintReference | undefined> {
	const role = 'identity' as const
	if (!options.redesign) {
		const looks = project.store
			.listAssets(workId, { kind: 'character' })
			.filter(
				(a) =>
					!a.baseAssetId &&
					a.status === 'drawn' &&
					a.currentContent &&
					a.assetId.startsWith(`${character.id}/`),
			)
		const look =
			looks.find((a) => a.assetId.split('/')[1] === options.outfitId) ??
			looks[0]
		const path = look?.currentContent?.path
		const bytes = path && (await readOptionalProjectBytes(project, path))
		if (path && bytes)
			return { path, role, label: `${character.name} design reference`, bytes }
	}
	const given = character.references?.[0]?.path
	const bytes = given && (await readOptionalProjectBytes(project, given))
	if (given && bytes)
		return {
			path: given,
			role,
			label: `${character.name} design reference`,
			bytes,
		}
	const original = await originalFigure(project, workId, character.id)
	if (!original) return
	return {
		path: original.path,
		role,
		label: `${character.name} design reference, cropped from the original book; ignore lettering, background, other people and anything held in the hands${original.color ? '' : '; it is monochrome, so take colors from the description'}`,
		bytes: await readOriginal(project, original.path, original.box),
	}
}

/** 地点长什么样：设定里给的参考优先，其次是已画的基准背景。 */
export async function locationReference(
	{
		project,
		workId,
		volumeId,
	}: { project: DomainProject; workId: string; volumeId: string },
	location: Location,
) {
	const baseId = resolveLocationBaseAssetId(project, workId, location.id)
	const path =
		location.references?.[0]?.path ??
		project.store.getAsset(workId, baseId)?.filePath ??
		defaultAssetFilePath(volumeId, workId, baseId)
	return {
		path,
		role: 'location' as const,
		label: `${location.name} location reference`,
		bytes: await readOptionalProjectBytes(project, path),
	}
}
