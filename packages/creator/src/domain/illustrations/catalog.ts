import sharp from 'sharp'
import type { DomainProject } from '../project'
import { illustrationFiles } from './screening'

const COLUMNS = 6
const CELL = 300
const GAP = 12
const BADGE = 44
export const SHEET_SIZE = COLUMNS * 4

/** 原书插图按出现顺序编号，对话里用「原图3」称呼。 */
export function originalCatalog(project: DomainProject, workId: string) {
	return [...illustrationFiles(project, workId).values()].map(
		({ cachePath: path, chapterTitle, source }, i) => ({
			id: `原图${i + 1}`,
			path,
			chapterTitle,
			source,
		}),
	)
}
export type OriginalPicture = ReturnType<typeof originalCatalog>[number]

// 七段数码：打包后的系统不一定有能给 SVG 用的字体。
const SEGMENTS = [
	'M4 2H16',
	'M17 3V15',
	'M17 17V29',
	'M4 30H16',
	'M3 17V29',
	'M3 3V15',
	'M4 16H16',
]
const LIT = [
	'012345',
	'12',
	'01346',
	'01236',
	'1256',
	'02356',
	'023456',
	'012',
	'0123456',
	'012356',
]
function badge(number: number) {
	const digits = [...String(number)]
	const width = digits.length * 22 + 14
	const glyphs = digits.map(
		(digit, i) =>
			`<path transform="translate(${8 + i * 22} 6)" d="${[...LIT[Number(digit)]].map((s) => SEGMENTS[Number(s)]).join('')}"/>`,
	)
	return Buffer.from(
		`<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${BADGE}"><rect width="100%" height="100%" fill="#111"/><g stroke="#fff" stroke-width="4" fill="none">${glyphs.join('')}</g></svg>`,
	)
}

/** 把一页原图拼成一张带编号的总览。 */
export async function originalSheet(
	project: DomainProject,
	pictures: readonly OriginalPicture[],
) {
	const step = CELL + GAP
	const tiles = await Promise.all(
		pictures.map(async ({ id, path }, i) => {
			const left = (i % COLUMNS) * step
			const top = Math.floor(i / COLUMNS) * step
			const input = await sharp(await project.readFile(path))
				.resize(CELL, CELL, { fit: 'contain', background: '#8c9098' })
				.flatten({ background: '#8c9098' })
				.png()
				.toBuffer()
			return [
				{ input, left, top },
				{ input: badge(Number(id.slice(2))), left, top },
			]
		}),
	)
	return sharp({
		create: {
			width: Math.min(pictures.length, COLUMNS) * step - GAP,
			height: Math.ceil(pictures.length / COLUMNS) * step - GAP,
			channels: 3,
			background: '#fff',
		},
	})
		.composite(tiles.flat())
		.jpeg({ quality: 82 })
		.toBuffer()
}
