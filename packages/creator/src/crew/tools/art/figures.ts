import type { Character } from '@novelive/format/model'
import { originalFigure, readOriginal } from '../../../domain/illustrations'
import type { DomainProject } from '../../../domain/project'
import { readOptionalProjectBytes } from './helpers'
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
