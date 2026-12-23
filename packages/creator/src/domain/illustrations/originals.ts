import sharp from 'sharp'
import type { IllustratedSource } from '../../contract/items'
import type { DomainProject } from '../project'
import { illustrationFiles } from './screening'

const MAX_EDGE = 1536
const PLATES = 2
type Box = NonNullable<
	NonNullable<IllustratedSource['subjects']>[number]['box']
>

/** 送进绘图请求的原图：缩到够用的尺寸，可只取其中一块。 */
export async function readOriginal(
	project: DomainProject,
	path: string,
	box?: Box,
) {
	const image = sharp(await project.readFile(path))
	if (box) {
		const { width, height } = await image.metadata()
		const at = (value: number, extent: number) =>
			Math.round((Math.min(1000, Math.max(0, value)) / 1000) * extent)
		// 框略放宽，发梢和衣摆不被切掉。
		const left = at(box.left - 20, width)
		const top = at(box.top - 20, height)
		image.extract({
			left,
			top,
			width: Math.max(1, at(box.right + 20, width) - left),
			height: Math.max(1, at(box.bottom + 20, height) - top),
		})
	}
	return image
		.resize(MAX_EDGE, MAX_EDGE, { fit: 'inside', withoutEnlargement: true })
		.webp({ quality: 90 })
		.toBuffer()
}

const colors = new WeakMap<DomainProject, Map<string, Promise<boolean>>>()

// 通道差的均值：黑白稿和泛黄的网点纸接近 0，彩页明显更高。
async function measureColor(project: DomainProject, path: string) {
	const data = await sharp(await project.readFile(path))
		.resize(48, 48, { fit: 'fill' })
		.removeAlpha()
		.toColourspace('srgb')
		.raw()
		.toBuffer()
	let spread = 0
	for (let i = 0; i < data.length; i += 3)
		spread +=
			Math.max(data[i], data[i + 1], data[i + 2]) -
			Math.min(data[i], data[i + 1], data[i + 2])
	return spread / (data.length / 3) > 12
}

function isColor(project: DomainProject, path: string) {
	let known = colors.get(project)
	if (!known) {
		known = new Map()
		colors.set(project, known)
	}
	let color = known.get(path)
	if (!color) {
		color = measureColor(project, path)
		known.set(path, color)
	}
	return color
}

// 只用有人看过并留下的图；没核对的可能是版权页或广告。
const kept = (project: DomainProject, workId: string) =>
	[...illustrationFiles(project, workId).values()]
		.map(({ cachePath, source }) => ({ path: cachePath, source }))
		.filter(({ source }) => source.keep && source.screenedBy)

/** 角色或地点在原书里最适合当参考的一处：先彩色，再设定页，再看画得多大。 */
export async function originalFigure(
	project: DomainProject,
	workId: string,
	entityId: string,
) {
	const found = kept(project, workId).flatMap(({ path, source }) =>
		(source.subjects ?? [])
			.filter(({ id }) => id === entityId)
			.map(({ box }) => ({
				path,
				box,
				page: source.category === 'character',
				area: box ? (box.right - box.left) * (box.bottom - box.top) : 1_000_000,
			})),
	)
	const rows = await Promise.all(
		found.map(async (row) => ({
			...row,
			color: await isColor(project, row.path),
		})),
	)
	return rows.sort(
		(a, b) =>
			Number(b.color) - Number(a.color) ||
			Number(b.page) - Number(a.page) ||
			b.area - a.area,
	)[0]
}

const plateRank = ['style', 'cg', 'character', 'location']

/** 可当画风参考的彩色原图；黑白插图只作人物参考。 */
export async function originalPlates(project: DomainProject, workId: string) {
	const rank = ({ category }: IllustratedSource) => {
		const at = plateRank.indexOf(category)
		return at < 0 ? plateRank.length : at
	}
	const plates: string[] = []
	for (const { path } of kept(project, workId).sort(
		(a, b) => rank(a.source) - rank(b.source),
	)) {
		if (await isColor(project, path)) plates.push(path)
		if (plates.length === PLATES) break
	}
	return plates
}
