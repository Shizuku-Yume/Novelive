import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { formatVersion, projectFiles } from '@novelive/format/model'
import sharp from 'sharp'
import { afterEach, beforeEach, expect, test } from 'vitest'
import { ILLUSTRATION_CROPS_INDEX_PATH } from '../../packages/creator/src/import/wizard/illustration-crops'
import { Project } from '../../packages/creator/src/project'
import {
	addCandidateVersion,
	finalizeCard,
	registerCards,
} from '../../packages/creator/src/project/visual-workbench'
import {
	installReference,
	listCharacterCrops,
	removeCharacterReference,
	removeReference,
	setCharacterReference,
	uploadCharacterReference,
} from '../../packages/creator/src/project/visual-workbench/references'
import { ref, seed } from '../fixtures/project-schema/seed'

/**
 * 视觉设定工作台的角色参考图操作（任务 08）：换一张 / 删除 / 上传。
 * 覆盖真实代码路径——定稿门禁、槽位替换的有序契约（references[0] 恒为
 * 全身）、删除不碰其他角色共享的裁图、上传的图片校验。不测重言式
 * （schema 自身的形状由契约测试负责）。
 */

let directory: string
let project: Project

beforeEach(async () => {
	directory = await mkdtemp(join(tmpdir(), 'novelive-vw-references-'))
	await seed(join(directory, 'project'))
	project = await Project.open(join(directory, 'project'))
})
afterEach(async () => {
	project.close()
	await rm(directory, { recursive: true, force: true })
})

const { workId } = ref

async function png(color: { r: number; g: number; b: number }) {
	return sharp({
		create: {
			width: 32,
			height: 48,
			channels: 3,
			background: color,
		},
	})
		.png()
		.toBuffer()
}

/** 写一份两人插图（emilia + subaru）与一张单人插图的裁切索引，
 * 裁图文件真实落盘（listCharacterCrops 的 cachePath 复制需要有文件）。 */
async function seedCropIndex() {
	const body = await png({ r: 200, g: 100, b: 100 })
	const face = await png({ r: 100, g: 200, b: 100 })
	const files: Record<string, Buffer> = {
		'source/imports/illustrations/crops/duo-emilia-body.png': body,
		'source/imports/illustrations/crops/duo-emilia-face.png': face,
		'source/imports/illustrations/crops/duo-subaru-body.png': body,
		'source/imports/illustrations/crops/duo-subaru-face.png': face,
		'source/imports/illustrations/crops/solo-emilia-body.png': body,
		'source/imports/illustrations/crops/solo-emilia-face.png': face,
	}
	for (const [path, bytes] of Object.entries(files))
		await project.writeFile(path, bytes)
	const sighting = (characterId: string, prefix: string) => ({
		characterId,
		confidence: 0.9,
		bodyBox: { x: 0, y: 0, width: 10, height: 40 },
		faceBox: { x: 2, y: 2, width: 8, height: 8 },
		bodyCropPath: `source/imports/illustrations/crops/${prefix}-body.png`,
		faceCropPath: `source/imports/illustrations/crops/${prefix}-face.png`,
	})
	const index = {
		formatVersion: 1,
		illustrations: [
			{
				id: 'duo',
				cachePath: 'source/imports/illustrations/duo.png',
				colorMode: 'color',
				sightings: [
					sighting('traveler', 'duo-emilia'),
					sighting('companion', 'duo-subaru'),
				],
			},
			{
				id: 'solo',
				cachePath: 'source/imports/illustrations/solo.png',
				colorMode: 'color',
				sightings: [sighting('traveler', 'solo-emilia')],
			},
		],
		characters: [],
		failures: [],
	}
	await project.writeFile(ILLUSTRATION_CROPS_INDEX_PATH, JSON.stringify(index))
}

async function seedCharacters() {
	await project.write(
		projectFiles.character({ level: 'series' }, 'companion'),
		{
			formatVersion,
			entries: [
				{ id: 'companion', name: '同伴', aliases: [], status: 'confirmed' },
			],
		},
	)
}

function registerWorkbench() {
	registerCards(project, workId, [
		{ cardId: 'style', kind: 'style' },
		{ cardId: 'traveler', kind: 'character', firstChapter: true },
	])
}

async function readReferences(characterId: string) {
	const document = await project.read(
		projectFiles.character({ level: 'series' }, characterId),
	)
	return (
		document.entries.find((entry) => entry.id === characterId)?.references ?? []
	)
}

async function failCode(run: () => unknown): Promise<string> {
	try {
		await run()
	} catch (error) {
		if (typeof error === 'object' && error !== null && 'code' in error)
			return String(error.code)
		throw error
	}
	throw new Error('预期抛错却正常返回')
}

// ---- listCharacterCrops ----

test('listCharacterCrops expands every sighting into full+face rows with multi-person flags', async () => {
	await seedCropIndex()
	await seedCharacters()
	const crops = await listCharacterCrops(project, [
		{ id: 'traveler', name: '旅人' },
		{ id: 'companion', name: '同伴' },
	])
	// duo 两人 × 2 槽位 + solo 一人 × 2 槽位 = 6 行。
	expect(crops).toHaveLength(6)
	const duoRows = crops.filter((crop) => crop.illustrationId === 'duo')
	expect(duoRows.every((crop) => crop.multiPerson)).toBe(true)
	const soloRows = crops.filter((crop) => crop.illustrationId === 'solo')
	expect(soloRows.every((crop) => !crop.multiPerson)).toBe(true)
	// 名称来自设定集，不是裸 id。
	expect(
		crops.find((crop) => crop.characterId === 'traveler')?.characterName,
	).toBe('旅人')
	// 槽位与文件路径对应：全身用 body 裁图，脸部用 face 裁图。
	const full = crops.find((crop) => crop.cropId === 'duo:traveler:full')
	expect(full?.cachePath).toBe(
		'source/imports/illustrations/crops/duo-emilia-body.png',
	)
	expect(
		crops.find((crop) => crop.cropId === 'duo:traveler:face')?.cachePath,
	).toBe('source/imports/illustrations/crops/duo-emilia-face.png')
})

test('listCharacterCrops filters by character and tolerates a missing index', async () => {
	await seedCropIndex()
	const only = await listCharacterCrops(
		project,
		[{ id: 'traveler', name: '旅人' }],
		'companion',
	)
	expect(only.length).toBeGreaterThan(0)
	expect(only.every((crop) => crop.characterId === 'companion')).toBe(true)
	// 没有裁切索引的工程：空数组，不是错误。
	project.close()
	await rm(join(directory, 'project'), { recursive: true, force: true })
	await seed(join(directory, 'project'))
	project = await Project.open(join(directory, 'project'))
	expect(await listCharacterCrops(project, [])).toEqual([])
})

// ---- installReference / removeReference 的有序契约 ----

test('installReference keeps the full-then-face-then-rest ordering contract', () => {
	const preserved = {
		path: 'source/references/x.png',
		description: '创作者提供的参考',
	}
	const face = { path: 'f.png', description: '脸部参考（裁自插图 a）' }
	// 从空数组装脸部：脸部之后没有全身可插——仍在保留条目之前。
	expect(installReference([preserved], 'face', face)).toEqual([face, preserved])
	// 再装全身：全身必须到 [0]，脸部第二，保留条目最后——出图契约
	// （references[0] 是 identity reference）不可被槽位替换打破。
	const full = { path: 'b.png', description: '全身参考（裁自插图 a）' }
	expect(installReference([face, preserved], 'full', full)).toEqual([
		full,
		face,
		preserved,
	])
	// 替换同槽位：旧的全身被顶掉，顺序不动。
	const newer = { path: 'b2.png', description: '全身参考（裁自插图 c）' }
	expect(installReference([full, face, preserved], 'full', newer)).toEqual([
		newer,
		face,
		preserved,
	])
	// 删除脸部：全身与保留条目原样。
	expect(removeReference([full, face, preserved], 'face')).toEqual([
		full,
		preserved,
	])
})

// ---- setCharacterReference ----

test('setCharacterReference installs another character’s crop (multi-person mis-split fix)', async () => {
	await seedCropIndex()
	await seedCharacters()
	registerWorkbench()
	// traveler 换一张全身：挑的是 companion 名下的裁图——多人图拆错的
	// 修正入口正是跨角色挑选。
	const references = await setCharacterReference(
		project,
		workId,
		'traveler',
		'full',
		'duo:companion:full',
	)
	expect(references[0]).toEqual({
		path: 'source/imports/illustrations/crops/duo-subaru-body.png',
		description: '全身参考（裁自插图 duo）',
	})
	// 持久化到设定集（03 的同一条写路径）。
	expect((await readReferences('traveler'))[0]?.path).toBe(
		'source/imports/illustrations/crops/duo-subaru-body.png',
	)
	// 再换脸部：全身原样保留，脸部插到全身之后。
	const next = await setCharacterReference(
		project,
		workId,
		'traveler',
		'face',
		'solo:traveler:face',
	)
	expect(next[0]?.description.startsWith('全身参考')).toBe(true)
	expect(next[1]).toEqual({
		path: 'source/imports/illustrations/crops/solo-emilia-face.png',
		description: '脸部参考（裁自插图 solo）',
	})
})

test('setCharacterReference rejects finalized cards and unknown crops/characters', async () => {
	await seedCropIndex()
	registerWorkbench()
	expect(
		await failCode(() =>
			setCharacterReference(
				project,
				workId,
				'traveler',
				'full',
				'missing:crop',
			),
		),
	).toBe('invalid_config')
	expect(
		await failCode(() =>
			setCharacterReference(
				project,
				workId,
				'ghost',
				'full',
				'duo:traveler:full',
			),
		),
	).toBe('not_found')
	// 定稿后一切参考变更都被拒：画风定稿 + 候选版本 → 角色定稿。
	finalizeCard(project, workId, 'style')
	await project.writeFile('candidates/traveler/default/v1/1.webp', 'x')
	addCandidateVersion(project, workId, {
		cardId: 'traveler',
		costumeId: 'default',
		entries: [
			{ cachePath: 'candidates/traveler/default/v1/1.webp', source: 'batch' },
		],
	})
	finalizeCard(project, workId, 'traveler')
	expect(
		await failCode(() =>
			setCharacterReference(
				project,
				workId,
				'traveler',
				'full',
				'duo:traveler:full',
			),
		),
	).toBe('invalid_config')
	expect(
		await failCode(() =>
			removeCharacterReference(project, workId, 'traveler', 'full'),
		),
	).toBe('invalid_config')
})

// ---- removeCharacterReference ----

test('removeCharacterReference drops only the target slot and never touches the other character', async () => {
	await seedCropIndex()
	await seedCharacters()
	registerWorkbench()
	await setCharacterReference(
		project,
		workId,
		'traveler',
		'full',
		'duo:traveler:full',
	)
	await setCharacterReference(
		project,
		workId,
		'traveler',
		'face',
		'duo:traveler:face',
	)
	// companion 也引用同一张裁图（多人图拆分后共享文件是常态）。
	await setCharacterReference(
		project,
		workId,
		'companion',
		'full',
		'duo:traveler:full',
	)
	const references = await removeCharacterReference(
		project,
		workId,
		'traveler',
		'full',
	)
	expect(
		references.some((entry) => entry.description.startsWith('全身参考')),
	).toBe(false)
	expect(
		references.some((entry) => entry.description.startsWith('脸部参考')),
	).toBe(true)
	// companion 的引用与裁图文件本身都不受影响。
	expect((await readReferences('companion'))[0]?.path).toBe(
		'source/imports/illustrations/crops/duo-emilia-body.png',
	)
	const bytes = await project.readFile(
		'source/imports/illustrations/crops/duo-emilia-body.png',
	)
	expect(bytes.length).toBeGreaterThan(0)
})

// ---- uploadCharacterReference ----

test('uploadCharacterReference validates, normalizes and installs the upload', async () => {
	await seedCharacters()
	registerWorkbench()
	const source = join(directory, 'upload.png')
	await writeFile(source, await png({ r: 50, g: 50, b: 200 }))
	const references = await uploadCharacterReference(
		project,
		workId,
		'traveler',
		'full',
		source,
	)
	expect(references[0]?.description).toBe('全身参考（创作者上传）')
	expect(references[0]?.path).toMatch(/^source\/references\/upload-.+\.png$/)
	// 归一化复制真实落在工程里，且是 sharp 可解码的 PNG。
	const uploadedPath = references[0]?.path
	expect(uploadedPath).toBeDefined()
	const stored = await project.readFile(uploadedPath ?? '')
	const metadata = await sharp(stored).metadata()
	expect(metadata.format).toBe('png')
	expect(metadata.width).toBe(32)
	// 非图片输入：invalid_config，工程里不写任何文件。
	const bogus = join(directory, 'notes.txt')
	await writeFile(bogus, '这不是图片')
	expect(
		await failCode(() =>
			uploadCharacterReference(project, workId, 'traveler', 'face', bogus),
		),
	).toBe('invalid_config')
	// 上传不存在的路径同样 invalid_config（不是裸 ENOENT 穿过 IPC）。
	expect(
		await failCode(() =>
			uploadCharacterReference(
				project,
				workId,
				'traveler',
				'face',
				join(directory, 'missing.png'),
			),
		),
	).toBe('invalid_config')
	// 上传的参考不是裁切路径——03 的重跑合并只按裁切前缀替换，
	// 创作者上传在重跑后仍然保留（这是 upload 与换一张的关键区别）。
	expect(
		references[0]?.path.startsWith('source/imports/illustrations/crops/'),
	).toBe(false)
})
