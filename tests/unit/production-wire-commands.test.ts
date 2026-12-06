import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, rm, stat, utimes, writeFile } from 'node:fs/promises'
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
import { createCreatorRuntime } from '../../packages/creator/src/runtime'
import { model } from '../fixtures/cassettes/m2-chat/fixture'
import { ref, seed } from '../fixtures/project-schema/seed'
import { createTestCipher } from '../fixtures/test-cipher'

/**
 * Finding 11: wire-level guard propagation. The commands must reject through
 * the real runtime registry — the same path the UI rides — with the
 * machine-readable codes consumers humanize, not bare scheduler throws.
 */

let directory: string
let dataDir: string

beforeEach(async () => {
	directory = await mkdtemp(join(tmpdir(), 'novelive-wire-'))
	dataDir = join(directory, 'data')
	await mkdir(join(dataDir, 'projects'), { recursive: true })
})
afterEach(async () => {
	await rm(directory, { recursive: true, force: true })
})

async function wireRuntime() {
	const projectDir = join(directory, 'project')
	await seed(projectDir)
	await writeFile(join(dataDir, 'projects', ref.workId), projectDir)
	const runtime = createCreatorRuntime({
		dataDir,
		generation: 1,
		cipher: createTestCipher(),
		keychainAvailable: true,
		onEvent: () => {},
	})
	await runtime.config.update({
		models: { main: { ...model, inheritFast: false } },
	})
	return runtime
}

test('production.redoChapter rejects unknown chapters with not_found across the wire', async () => {
	const runtime = await wireRuntime()
	try {
		await expect(
			runtime.registry.run(
				'production.redoChapter',
				{ workId: ref.workId, chapterId: 'ch-missing' },
				new AbortController().signal,
			),
		).rejects.toMatchObject({ code: 'not_found' })
	} finally {
		await runtime.shutdown()
	}
})

test('production.redoChapter rejects a chapter whose rows do not exist yet with not_found, not a crash', async () => {
	const runtime = await wireRuntime()
	try {
		// The seeded chapter is real in the work package but no chapter task
		// row exists (production never started): the guard answers not_found.
		await expect(
			runtime.registry.run(
				'production.redoChapter',
				{ workId: ref.workId, chapterId: ref.chapterId },
				new AbortController().signal,
			),
		).rejects.toMatchObject({ code: 'not_found' })
	} finally {
		await runtime.shutdown()
	}
})

test('production.unprioritizeChapter rejects unknown chapters with not_found across the wire', async () => {
	const runtime = await wireRuntime()
	try {
		await expect(
			runtime.registry.run(
				'production.unprioritizeChapter',
				{ workId: ref.workId, chapterId: 'ch-missing' },
				new AbortController().signal,
			),
		).rejects.toMatchObject({ code: 'not_found' })
	} finally {
		await runtime.shutdown()
	}
})

test('production.redrawCandidates rejects with a typed guard when the workbench has no matching candidates', async () => {
	const runtime = await wireRuntime()
	try {
		// redrawCandidates is the workbench successor of regenerateCandidates
		// (task 06). Before any preparation the style card is not final, so
		// prepareRedraw's first guard rejects deterministically with
		// visual_style_not_final (the card-existence invalid_config check comes
		// after the style gate) — the wire caller must see that typed code,
		// never an internal error. The input schema itself is also validated:
		// a missing note fails schema rejection before reaching the session.
		const input = {
			workId: ref.workId,
			cardId: 'emilia',
			costumeId: 'default',
			baseVersion: 1,
			baseCandidateIndex: 1,
			note: '换一种发型',
			count: 2,
		}
		await expect(
			runtime.registry.run(
				'production.redrawCandidates',
				input,
				new AbortController().signal,
			),
		).rejects.toMatchObject({ code: 'visual_style_not_final' })
	} finally {
		await runtime.shutdown()
	}
})

test('production.finalizeCard rejects unknown cards with a typed guard across the wire', async () => {
	const runtime = await wireRuntime()
	try {
		await expect(
			runtime.registry.run(
				'production.finalizeCard',
				{ workId: ref.workId, cardId: 'no-such-card' },
				new AbortController().signal,
			),
		).rejects.toMatchObject({ code: 'invalid_config' })
	} finally {
		await runtime.shutdown()
	}
})

test('production.drawStyleSamples rejects unknown works with not_found across the wire', async () => {
	const runtime = await wireRuntime()
	try {
		// 「画几张画风样张」（任务 08 修复轮 M2 的按需入口）：与姊妹命令同
		// 一条 wire——未知作品在会话门禁之前以 not_found 拒绝，绝不是
		// internal error。
		await expect(
			runtime.registry.run(
				'production.drawStyleSamples',
				{ workId: '00000000-0000-4000-8000-000000000000' },
				new AbortController().signal,
			),
		).rejects.toMatchObject({ code: 'not_found' })
		// count 的范围由 schema 层钳制（1–4）：越界输入到不了会话。
		await expect(
			runtime.registry.run(
				'production.drawStyleSamples',
				{ workId: ref.workId, count: 9 },
				new AbortController().signal,
			),
		).rejects.toMatchObject({ code: 'invalid_config' })
	} finally {
		await runtime.shutdown()
	}
})

test('production commands reject unknown works with not_found across the wire', async () => {
	const runtime = await wireRuntime()
	try {
		for (const command of [
			'production.redoChapter',
			'production.unprioritizeChapter',
		] as const)
			await expect(
				runtime.registry.run(
					command,
					{ workId: '00000000-0000-4000-8000-000000000000', chapterId: 'c' },
					new AbortController().signal,
				),
			).rejects.toMatchObject({ code: 'not_found' })
		// redrawCandidates 的绑定解析在最前：未知作品在会话门禁之前就以
		// not_found 拒绝——书库没有这个 binding。绝不能是 internal error。
		await expect(
			runtime.registry.run(
				'production.redrawCandidates',
				{
					workId: '00000000-0000-4000-8000-000000000000',
					cardId: 'c',
					costumeId: 'default',
					baseVersion: 1,
					baseCandidateIndex: 1,
					note: '重画',
					count: 1,
				},
				new AbortController().signal,
			),
		).rejects.toMatchObject({ code: 'not_found' })
	} finally {
		await runtime.shutdown()
	}
})

/**
 * 任务 08 的角色参考图命令走同一条 wire：裁图列表的缓存副本投影、
 * 换一张的跨角色挑选与定稿门禁、上传校验。运行时打开工程前把裁切索引
 * 与裁图文件写进工程（03 的产出形状），命令经真实 registry 调用。
 */
async function wireRuntimeWithCrops() {
	const projectDir = join(directory, 'project')
	await seed(projectDir)
	// 裁切索引与裁图文件必须在 runtime 打开工程之前落盘。
	const project = await Project.open(projectDir)
	try {
		const cropPng = await sharp({
			create: {
				width: 16,
				height: 24,
				channels: 3,
				background: { r: 1, g: 2, b: 3 },
			},
		})
			.png()
			.toBuffer()
		for (const path of [
			'source/imports/illustrations/crops/duo-traveler-body.png',
			'source/imports/illustrations/crops/duo-traveler-face.png',
		])
			await project.writeFile(path, cropPng)
		const index = {
			formatVersion: 1,
			illustrations: [
				{
					id: 'duo',
					cachePath: 'source/imports/illustrations/duo.png',
					colorMode: 'color',
					sightings: [
						{
							characterId: 'traveler',
							confidence: 0.9,
							bodyBox: { x: 0, y: 0, width: 10, height: 40 },
							faceBox: { x: 2, y: 2, width: 8, height: 8 },
							bodyCropPath:
								'source/imports/illustrations/crops/duo-traveler-body.png',
							faceCropPath:
								'source/imports/illustrations/crops/duo-traveler-face.png',
						},
						{
							characterId: 'companion',
							confidence: 0.8,
							bodyBox: { x: 20, y: 0, width: 10, height: 40 },
							faceBox: { x: 22, y: 2, width: 8, height: 8 },
							bodyCropPath:
								'source/imports/illustrations/crops/duo-traveler-body.png',
							faceCropPath:
								'source/imports/illustrations/crops/duo-traveler-face.png',
						},
					],
				},
			],
			characters: [],
			failures: [],
		}
		await project.writeFile(
			ILLUSTRATION_CROPS_INDEX_PATH,
			JSON.stringify(index),
		)
		registerCards(project, ref.workId, [
			{ cardId: 'style', kind: 'style' },
			{ cardId: 'traveler', kind: 'character', firstChapter: true },
		])
	} finally {
		project.close()
	}
	await writeFile(join(dataDir, 'projects', ref.workId), projectDir)
	const runtime = createCreatorRuntime({
		dataDir,
		generation: 1,
		cipher: createTestCipher(),
		keychainAvailable: true,
		onEvent: () => {},
	})
	await runtime.config.update({
		models: { main: { ...model, inheritFast: false } },
	})
	return runtime
}

test('production.listCharacterCrops serves content-addressed cache copies across the wire', async () => {
	const runtime = await wireRuntimeWithCrops()
	try {
		const result = (await runtime.registry.run(
			'production.listCharacterCrops',
			{ workId: ref.workId },
			new AbortController().signal,
		)) as {
			crops: {
				cropId: string
				characterId: string
				slot: string
				multiPerson: boolean
				cachePath: string
			}[]
		}
		// 一张插图两个角色 × 全身/脸部 = 4 行；multiPerson 由同图角色数推导。
		expect(result.crops).toHaveLength(4)
		expect(result.crops.every((crop) => crop.multiPerson)).toBe(true)
		// cachePath 是缓存副本（production/<hash>），不是工程内路径——
		// novelive://cache 协议只服务 userData 缓存目录。
		for (const crop of result.crops) {
			expect(crop.cachePath).toMatch(/^production\/[0-9a-f]{64}\.png$/)
			expect(crop.cachePath.startsWith('source/')).toBe(false)
		}
		// 按角色过滤。
		const filtered = (await runtime.registry.run(
			'production.listCharacterCrops',
			{ workId: ref.workId, characterId: 'companion' },
			new AbortController().signal,
		)) as { crops: { characterId: string }[] }
		expect(filtered.crops).toHaveLength(2)
		expect(
			filtered.crops.every((crop) => crop.characterId === 'companion'),
		).toBe(true)
	} finally {
		await runtime.shutdown()
	}
})

test('production.setCharacterReference assigns a crop and returns updated references across the wire', async () => {
	const runtime = await wireRuntimeWithCrops()
	try {
		const result = (await runtime.registry.run(
			'production.setCharacterReference',
			{
				workId: ref.workId,
				characterId: 'traveler',
				slot: 'full',
				cropId: 'duo:companion:full',
			},
			new AbortController().signal,
		)) as { references: { path: string; description: string }[] }
		// path 出网前投影成内容寻址的缓存副本（与候选快照同一语义——
		// 工程内路径服务不到 novelive://cache）；槽位与来源标注不变。
		expect(result.references[0]?.path).toMatch(
			/^production\/[0-9a-f]{64}\.png$/,
		)
		expect(result.references[0]?.description).toBe('全身参考（裁自插图 duo）')
		// 删除同一槽位后 references 里不再有全身条目。
		const removed = (await runtime.registry.run(
			'production.removeCharacterReference',
			{ workId: ref.workId, characterId: 'traveler', slot: 'full' },
			new AbortController().signal,
		)) as { references: { description: string }[] }
		expect(
			removed.references.some((entry) =>
				entry.description.startsWith('全身参考'),
			),
		).toBe(false)
	} finally {
		await runtime.shutdown()
	}
})

test('production.setCharacterReference rejects a finalized card with invalid_config across the wire', async () => {
	const runtime = await wireRuntimeWithCrops()
	try {
		// 定稿 traveler：先定画风、备候选、再定角色（与 finalize 门禁同一
		// 持久层路径——项目库由会话共享打开，直接走同一 Project 数据库句柄
		// 经 runtime 内的会话不可达，这里开一个独立连接到同一文件）。
		const projectDir = join(directory, 'project')
		const project = await Project.open(projectDir)
		try {
			finalizeCard(project, ref.workId, 'style')
			await project.writeFile('candidates/traveler/default/v1/1.webp', 'x')
			addCandidateVersion(project, ref.workId, {
				cardId: 'traveler',
				costumeId: 'default',
				entries: [
					{
						cachePath: 'candidates/traveler/default/v1/1.webp',
						source: 'batch',
					},
				],
			})
			finalizeCard(project, ref.workId, 'traveler')
		} finally {
			project.close()
		}
		await expect(
			runtime.registry.run(
				'production.setCharacterReference',
				{
					workId: ref.workId,
					characterId: 'traveler',
					slot: 'full',
					cropId: 'duo:traveler:full',
				},
				new AbortController().signal,
			),
		).rejects.toMatchObject({ code: 'invalid_config' })
	} finally {
		await runtime.shutdown()
	}
})

test('production.uploadCharacterReference rejects non-image input with invalid_config across the wire', async () => {
	const runtime = await wireRuntimeWithCrops()
	try {
		const bogus = join(directory, 'notes.txt')
		await writeFile(bogus, '纯文本，不是图片')
		await expect(
			runtime.registry.run(
				'production.uploadCharacterReference',
				{
					workId: ref.workId,
					characterId: 'traveler',
					slot: 'full',
					path: bogus,
				},
				new AbortController().signal,
			),
		).rejects.toMatchObject({ code: 'invalid_config' })
		// 真实 PNG 上传成功并写进 references（描述标上传）。
		const uploadPng = join(directory, 'upload.png')
		await writeFile(
			uploadPng,
			await sharp({
				create: {
					width: 8,
					height: 8,
					channels: 3,
					background: { r: 9, g: 9, b: 9 },
				},
			})
				.png()
				.toBuffer(),
		)
		const result = (await runtime.registry.run(
			'production.uploadCharacterReference',
			{
				workId: ref.workId,
				characterId: 'traveler',
				slot: 'face',
				path: uploadPng,
			},
			new AbortController().signal,
		)) as { references: { path: string; description: string }[] }
		expect(result.references[0]?.description).toBe('脸部参考（创作者上传）')
		expect(result.references[0]?.path).toMatch(
			/^production\/[0-9a-f]{64}\.png$/,
		)
	} finally {
		await runtime.shutdown()
	}
})

test('reference outputs and bible.get derive the structured slot server-side in one place', async () => {
	// wire 投影层的槽位派生（任务 08 修复轮）：UI 不匹配中文前缀，槽位由
	// 服务端按 description 前缀落到输出上（不落库）。覆盖真实路径：
	// - setCharacterReference 命令返回（裁图参考，description 以「全身参考」开头）；
	// - bible.get 角色条目（同一投影语义——历史继承的杂项参考无 slot）。
	const runtime = await wireRuntimeWithCrops()
	try {
		const assigned = (await runtime.registry.run(
			'production.setCharacterReference',
			{
				workId: ref.workId,
				characterId: 'traveler',
				slot: 'full',
				cropId: 'duo:traveler:full',
			},
			new AbortController().signal,
		)) as {
			references: { path: string; description: string; slot?: string }[]
		}
		expect(assigned.references[0]?.slot).toBe('full')

		// 写一条无槽位前缀的历史继承参考（不走命令——直接写设定集文件，
		// 模拟旧工程里手工/杂项的参考条目）。
		const projectDir = join(directory, 'project')
		const project = await Project.open(projectDir)
		try {
			const document = await project.read(
				projectFiles.character({ level: 'series' }, 'traveler'),
			)
			const entry = document.entries.find(
				(candidate) => candidate.id === 'traveler' && !candidate.conflict,
			)
			if (!entry) throw new Error('预期播种的 traveler 条目存在')
			await project.write(
				projectFiles.character({ level: 'series' }, 'traveler'),
				{
					formatVersion,
					entries: [
						{
							...entry,
							references: [
								...(entry.references ?? []),
								{
									path: 'source/imports/illustrations/crops/duo-traveler-face.png',
									description: '创作者早年提供的参考',
								},
							],
						},
					],
				},
			)
		} finally {
			project.close()
		}

		const bible = (await runtime.registry.run(
			'bible.get',
			{ workId: ref.workId, volumeId: ref.volumeId },
			new AbortController().signal,
		)) as {
			characters: {
				id: string
				references?: { path: string; description: string; slot?: string }[]
			}[]
		}
		const traveler = bible.characters.find(
			(entry) => entry.id === 'traveler' && entry.references !== undefined,
		)
		expect(traveler).toBeDefined()
		const slotted = traveler?.references?.find((reference) =>
			reference.description.startsWith('全身参考'),
		)
		const legacy = traveler?.references?.find(
			(reference) => reference.description === '创作者早年提供的参考',
		)
		expect(slotted?.slot).toBe('full')
		// 无槽位前缀的杂项参考没有 slot 字段——UI 按「不进槽位画板」处理。
		expect(legacy).toBeDefined()
		expect(legacy?.slot).toBeUndefined()
		// bible.get 的 path 投影同一语义：内容寻址缓存副本（不是工程内路径）。
		expect(slotted?.path).toMatch(/^production\/[0-9a-f]{64}\.png$/)
		expect(legacy?.path).toMatch(/^production\/[0-9a-f]{64}\.png$/)
	} finally {
		await runtime.shutdown()
	}
})

test('production.stop with cardId+costumeId aborts only that redraw batch across the wire', async () => {
	// 逐组停止（任务 08 修复轮）：造型区「停止」不应打断整部作品的生产。
	// 输入形状由 schema 层收口：cardId/costumeId 必须成对，只给一个被
	// registry 的契约校验拦在会话之外（命令参数无效——registry 的输入
	// 校验失败一律 invalid_config，与「作品/卡不存在」的运行期门禁同码
	// 但更早）。
	const runtime = await wireRuntimeWithCrops()
	try {
		await expect(
			runtime.registry.run(
				'production.stop',
				{ workId: ref.workId, cardId: 'traveler' },
				new AbortController().signal,
			),
		).rejects.toMatchObject({ code: 'invalid_config' })
		// 成对输入是合法形状：没有在跑的重画批次时是零计数幂等返回
		// （什么都不会被停——队列、准备原样）。
		const scoped = (await runtime.registry.run(
			'production.stop',
			{ workId: ref.workId, cardId: 'traveler', costumeId: 'default' },
			new AbortController().signal,
		)) as {
			cancelledQueued: number
			abortedRunning: number
			preparationStopped: boolean
		}
		expect(scoped).toEqual({
			workId: ref.workId,
			mode: 'immediate',
			cancelledQueued: 0,
			abortedRunning: 0,
			preparationStopped: false,
		})
		// 全作品停止（缺省形状）语义不变。
		const full = (await runtime.registry.run(
			'production.stop',
			{ workId: ref.workId },
			new AbortController().signal,
		)) as { cancelledQueued: number; preparationStopped: boolean }
		expect(full.cancelledQueued).toBeTypeOf('number')
	} finally {
		await runtime.shutdown()
	}
})

test('bible.get memoizes reference copies by mtime+size — no re-read while the key holds, re-read once content changes', async () => {
	// M4（任务 08 修复轮）：bible.patch 触发的 bible.changed 让界面每次按键
	// 重读一遍 bible.get——投影不得逐张重读重哈希参考图。探测不依赖 mock，
	// 走公开可观察行为的双向证明：
	// 1) 覆写源文件为「不同字节、相同长度」，再用 utimes 把 mtime 精确调回
	//    首次记忆时的值——mtime+size 键不变 → 命中记忆 → 返回的还是旧内容
	//    哈希 H1。若实现真的重读了源文件，内容寻址的哈希必然变成新内容的
	//    H2——相同返回路径本身就证明读没有发生。
	// 2) 再覆写一次并放任 mtime 前进（writeFile 自然 bump，整秒钉值距今
	//    多年，必然严格更大）→ 键变 → 重读 → 返回新哈希 H2，且缓存目录里
	//    出现对应的第二个副本。
	//
	// utimes 的亚毫秒精度会被截断（mtimeMs 小数部分经秒级系统调用往返后
	// 丢失），所以源文件的 mtime 在第一次 bible.get 前就钉到一个整秒固定
	// 值——首次记忆的键就是这个整秒值，重写后调回同一整秒值才能保证键
	// 逐位相同。
	const runtime = await wireRuntimeWithCrops()
	try {
		// 建立一张真实的角色参考图（裁图进 references，与 UI 的路径相同）。
		const assigned = (await runtime.registry.run(
			'production.setCharacterReference',
			{
				workId: ref.workId,
				characterId: 'traveler',
				slot: 'full',
				cropId: 'duo:traveler:full',
			},
			new AbortController().signal,
		)) as { references: { path: string }[] }
		const originalPath = assigned.references[0]?.path
		expect(originalPath).toMatch(/^production\/[0-9a-f]{64}\.png$/)
		const hashOf = (bytes: Buffer) =>
			createHash('sha256').update(bytes).digest('hex')
		const hashPart = (cachePath: string) =>
			cachePath.match(/^production\/([0-9a-f]{64})\.png$/)?.[1]
		const cacheRoot = join(dataDir, 'cache')
		const cropPath = 'source/imports/illustrations/crops/duo-traveler-body.png'
		const projectDir = join(directory, 'project')
		const pinnedTime = new Date('2024-06-01T00:00:00Z')

		// 钉住源文件 mtime，再发第一次 bible.get：未命中——读源文件并复制
		// 出内容寻址副本，记忆的键带这个整秒 mtime。
		await utimes(join(projectDir, cropPath), pinnedTime, pinnedTime)
		const first = (await runtime.registry.run(
			'bible.get',
			{ workId: ref.workId, volumeId: ref.volumeId },
			new AbortController().signal,
		)) as {
			characters: { id: string; references?: { path: string }[] }[]
		}
		const referencePathOf = (bible: typeof first) =>
			bible.characters
				.find((entry) => entry.id === 'traveler')
				?.references?.find((reference) =>
					reference.path.startsWith('production/'),
				)?.path
		const firstPath = referencePathOf(first)
		expect(firstPath).toBe(originalPath)
		expect(firstPath).toBeDefined()
		// 缓存副本真实存在于 userData 缓存目录。
		await stat(join(cacheRoot, firstPath as string))

		// 覆写源文件：不同字节、相同长度，mtime 调回同一整秒钉值 → 键不变。
		const project = await Project.open(projectDir)
		try {
			const bytes = await project.readFile(cropPath)
			expect(hashPart(firstPath as string)).toBe(hashOf(bytes))
			const swapped = Buffer.from(bytes)
			swapped[swapped.length - 1] = swapped[swapped.length - 1] ^ 0xff
			expect(swapped.length).toBe(bytes.length)
			expect(hashOf(swapped)).not.toBe(hashOf(bytes))
			await project.writeFile(cropPath, swapped)
			await utimes(join(projectDir, cropPath), pinnedTime, pinnedTime)
		} finally {
			project.close()
		}

		// 第二次 bible.get：mtime+size 都与首次相同 → 记忆命中，不重读——
		// 证据是返回的哈希仍是旧内容的 H1，而不是磁盘上新内容的哈希。
		const second = (await runtime.registry.run(
			'bible.get',
			{ workId: ref.workId, volumeId: ref.volumeId },
			new AbortController().signal,
		)) as typeof first
		expect(referencePathOf(second)).toBe(firstPath)

		// 第三次：再覆写一次并放任 mtime 前进 → 键变 → 重读 → 哈希切换到
		// 新内容，缓存目录里出现第二个副本。
		const project2 = await Project.open(projectDir)
		let rewrittenHash: string
		try {
			const bytes = await project2.readFile(cropPath)
			const again = Buffer.from(bytes)
			again[again.length - 1] = again[again.length - 1] ^ 0x0f
			rewrittenHash = hashOf(again)
			await project2.writeFile(cropPath, again)
		} finally {
			project2.close()
		}
		const third = (await runtime.registry.run(
			'bible.get',
			{ workId: ref.workId, volumeId: ref.volumeId },
			new AbortController().signal,
		)) as typeof first
		const thirdPath = referencePathOf(third)
		expect(thirdPath).toBeDefined()
		expect(thirdPath).not.toBe(firstPath)
		expect(hashPart(thirdPath as string)).toBe(rewrittenHash)
		await stat(join(cacheRoot, thirdPath as string))
	} finally {
		await runtime.shutdown()
	}
})
