import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { ChapterRef } from '@novelive/format/model'
import sharp from 'sharp'
import { isFsError } from '../../fs-error'
import { primaryStyle } from '../assets'
import { type DomainProject, DomainProjectError } from '../project'
import { readWorld, type World, worldInfo } from './book'
import { characterCard } from './card'
import { withTextChunks } from './png'

const WIDTH = 800
const HEIGHT = 1200

/** 角色定稿的基准立绘。 */
export function portraitOf(
	project: DomainProject,
	workId: string,
	characterId: string,
) {
	return project.store
		.listAssets(workId, { kind: 'character' })
		.find(
			(asset) =>
				!asset.baseAssetId &&
				asset.currentContent &&
				asset.assetId.startsWith(`${characterId}/`),
		)
}

async function cardPicture(
	project: DomainProject,
	workId: string,
	characterId: string,
) {
	const visual = primaryStyle(project, workId)?.currentContent
	const base = visual
		? sharp(await project.readFile(visual.path))
				.resize(WIDTH, HEIGHT, { fit: 'cover' })
				.blur(24)
				.modulate({ brightness: 0.9 })
		: sharp({
				create: {
					width: WIDTH,
					height: HEIGHT,
					channels: 3,
					background: '#d9dce3',
				},
			})
	const sprite = portraitOf(project, workId, characterId)?.currentContent
	if (sprite) {
		const input = await sharp(await project.readFile(sprite.path))
			.trim()
			.resize(WIDTH - 40, HEIGHT - 80, {
				fit: 'inside',
				withoutEnlargement: false,
			})
			.png()
			.toBuffer()
		// 立绘裁在膝上，贴着画布底边放。
		base.composite([{ input, gravity: 'south' }])
	}
	return base.png().toBuffer()
}

const fileName = (name: string) =>
	name
		.replace(/[\\/:*?"<>|\p{Cc}]/gu, ' ')
		.trim()
		.slice(0, 80) || 'Novelive'

// 同名文件加序号，不覆盖用户已有的。
async function writeNew(
	directory: string,
	name: string,
	extension: string,
	bytes: Buffer | string,
) {
	for (let n = 1; ; n++) {
		const file = `${fileName(name)}${n > 1 ? ` ${n}` : ''}.${extension}`
		try {
			await writeFile(join(directory, file), bytes, { flag: 'wx' })
			return file
		} catch (error) {
			if (!isFsError(error, 'EEXIST')) throw error
		}
	}
}

export function lineCounts(world: World) {
	const counts = new Map<string, number>()
	for (const { lines } of world.scenes)
		for (const { speaker, narration } of lines)
			if (speaker && !narration)
				counts.set(speaker, (counts.get(speaker) ?? 0) + 1)
	return counts
}

export async function exportTavern(
	project: DomainProject,
	ref: Omit<ChapterRef, 'chapterId'>,
	{
		directory,
		characterIds,
		signal,
	}: {
		directory: string
		characterIds: readonly string[]
		signal?: AbortSignal
	},
) {
	const world = await readWorld(project, ref)
	const files: string[] = []
	for (const id of characterIds) {
		signal?.throwIfAborted()
		const character = world.bible.character.find((c) => c.id === id)
		if (!character)
			throw new DomainProjectError('not_found', '设定集里找不到这个角色。', id)
		const { v2, v3 } = characterCard(world, character)
		const picture = await cardPicture(project, ref.workId, id)
		files.push(
			await writeNew(
				directory,
				character.name,
				'png',
				withTextChunks(picture, { chara: v2, ccv3: v3 }),
			),
		)
	}
	signal?.throwIfAborted()
	files.push(
		await writeNew(
			directory,
			world.title,
			'json',
			`${JSON.stringify(worldInfo(world.entries), null, '\t')}\n`,
		),
	)
	return { files, entryCount: world.entries.length }
}
