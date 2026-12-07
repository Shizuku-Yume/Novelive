import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
	defaultWorkSettings,
	formatVersion,
	projectFiles,
} from '@novelive/format/model'
import sharp from 'sharp'
import { afterEach, expect, test, vi } from 'vitest'
import { createConfigStore } from '../../packages/creator/src/config'
import {
	applyDerivedAccent,
	saveSettings,
} from '../../packages/creator/src/editor/rules/settings'
import { importTxtProject } from '../../packages/creator/src/import/wizard'
import {
	deriveAccentFromImage,
	deriveAccentFromPixels,
} from '../../packages/creator/src/pipeline/art/accent'
import { Project } from '../../packages/creator/src/project'
import { listLibrary } from '../../packages/creator/src/project/library'
import { createProduction } from '../../packages/creator/src/project/production'
import { registerCards } from '../../packages/creator/src/project/visual-workbench'
import { createCreatorRuntime } from '../../packages/creator/src/runtime'
import { configuration } from '../fixtures/cassettes/m1b-gate/fixture'
import { kernelRequest, kernelSse } from '../fixtures/kernel-sse'
import { createTestCipher } from '../fixtures/test-cipher'

const workId = 'f947f6e9-b854-4b16-b322-6aad47eb5df8'
const volumeId = 'v0001'
const chapterId = 'ch0001'

const cleanupDirs: string[] = []

afterEach(async () => {
	vi.unstubAllEnvs()
	await Promise.all(
		cleanupDirs
			.splice(0)
			.map((dir) => rm(dir, { recursive: true, force: true })),
	)
})

async function makeTempDir(prefix: string) {
	const dir = await mkdtemp(join(tmpdir(), prefix))
	cleanupDirs.push(dir)
	return dir
}

function solidPixels(
	width: number,
	height: number,
	rgba: [number, number, number, number],
) {
	const buffer = new Uint8Array(width * height * 4)
	for (let i = 0; i < width * height; i++) {
		buffer[i * 4] = rgba[0]
		buffer[i * 4 + 1] = rgba[1]
		buffer[i * 4 + 2] = rgba[2]
		buffer[i * 4 + 3] = rgba[3]
	}
	return buffer
}

async function createSolidWebp(r: number, g: number, b: number) {
	return sharp({
		create: {
			width: 32,
			height: 32,
			channels: 3,
			background: { r, g, b },
		},
	})
		.webp()
		.toBuffer()
}

function hexToRgb(hex: string): [number, number, number] {
	const clean = hex.slice(1)
	return [
		Number.parseInt(clean.slice(0, 2), 16),
		Number.parseInt(clean.slice(2, 4), 16),
		Number.parseInt(clean.slice(4, 6), 16),
	]
}

async function seedWorkProject(options?: {
	accent?: string
	accentSource?: 'main-visual' | 'manual'
}) {
	const root = await makeTempDir('novelive-main-visual-accent-')
	const projectDir = join(root, 'project')
	const project = await Project.create(projectDir, {
		formatVersion,
		seriesId: 'series',
		title: '海灯',
		volumeIds: [volumeId],
	})
	project.tasks.registerWork({ workId, title: '海灯' })
	await project.write(projectFiles.volume(volumeId), {
		formatVersion,
		volumeId,
		title: '卷一',
		workIds: [workId],
	})
	await project.write(projectFiles.work(volumeId, workId), {
		formatVersion,
		workId,
		title: '海灯',
		version: 0,
		appVersion: '0.1.0',
		minReaderVersion: 1,
		language: 'zh',
		chapterIds: [chapterId],
		settings: {
			...defaultWorkSettings(),
			...(options?.accent !== undefined ? { accent: options.accent } : {}),
			...(options?.accentSource !== undefined
				? { accentSource: options.accentSource }
				: {}),
		},
	})
	await project.write(projectFiles.chapter({ volumeId, workId, chapterId }), {
		formatVersion,
		chapterId,
		title: '第一章',
		sceneIds: [],
		paragraphIds: ['p0001'],
		cg: [],
	})
	await project.writeFile(projectFiles.chapterText(chapterId), '海风吹过。\n')
	return { root, projectDir, project }
}

test('deriveAccentFromPixels is pure, deterministic, prefers dominant saturated hue and clamps lightness/saturation', () => {
	// 80% neutral gray + 20% vivid crimson -> crimson accent wins over gray background
	const width = 10
	const height = 10
	const pixels = solidPixels(width, height, [215, 215, 215, 255])
	for (let i = 0; i < 20; i++) {
		pixels[i * 4] = 210
		pixels[i * 4 + 1] = 35
		pixels[i * 4 + 2] = 55
		pixels[i * 4 + 3] = 255
	}
	const first = deriveAccentFromPixels(pixels, width, height)
	const second = deriveAccentFromPixels(pixels, width, height)
	expect(first).toBe(second)
	expect(first).toMatch(/^#[0-9a-f]{6}$/)
	const [r, g, b] = hexToRgb(first)
	expect(r).toBeGreaterThan(g)
	expect(r).toBeGreaterThan(b)

	// Extreme neon/pastel pixels are clamped into a usable accent lightness range
	const pastel = solidPixels(4, 4, [250, 220, 230, 255])
	const pastelAccent = deriveAccentFromPixels(pastel, 4, 4)
	const [pr, pg, pb] = hexToRgb(pastelAccent)
	expect(Math.max(pr, pg, pb)).toBeLessThan(230)
	expect(pr).toBeGreaterThan(pg)

	// Pure grayscale and fully transparent buffers return valid deterministic hex
	expect(
		deriveAccentFromPixels(solidPixels(4, 4, [128, 128, 128, 255]), 4, 4),
	).toMatch(/^#[0-9a-f]{6}$/)
	expect(deriveAccentFromPixels(solidPixels(4, 4, [0, 0, 0, 0]), 4, 4)).toMatch(
		/^#[0-9a-f]{6}$/,
	)
})

test('deriveAccentFromImage downsamples WebP bytes deterministically', async () => {
	const blueWebp = await createSolidWebp(30, 95, 215)
	const a = await deriveAccentFromImage(blueWebp)
	const b = await deriveAccentFromImage(blueWebp)
	expect(a).toBe(b)
	expect(a).toMatch(/^#[0-9a-f]{6}$/)
	const [r, g, bl] = hexToRgb(a)
	expect(bl).toBeGreaterThan(g)
	expect(bl).toBeGreaterThan(r)
})

test('applyDerivedAccent preserves legacy manual accent without accentSource', async () => {
	const { project } = await seedWorkProject({ accent: '#123456' })
	try {
		const blue = await createSolidWebp(35, 100, 210)
		const result = await applyDerivedAccent(project, volumeId, workId, blue)
		expect(result.updated).toBe(false)
		const persisted = (await project.read(projectFiles.work(volumeId, workId)))
			.settings
		expect(persisted.accent).toBe('#123456')
		expect(persisted.accentSource).toBeUndefined()
	} finally {
		project.close()
	}
})

test('work.restoreDerivedAccent restores derived color over IPC registry and fails cleanly when main visual is missing', async () => {
	const { root, projectDir, project } = await seedWorkProject({
		accent: '#c04030',
		accentSource: 'manual',
	})
	project.close()

	await mkdir(join(root, 'projects'), { recursive: true })
	await writeFile(join(root, 'projects', workId), projectDir)

	const runtime = createCreatorRuntime({
		dataDir: root,
		generation: 1,
		cipher: createTestCipher(),
		keychainAvailable: true,
	})
	const signal = new AbortController().signal
	try {
		await expect(
			runtime.registry.run('work.restoreDerivedAccent', { workId }, signal),
		).rejects.toMatchObject({ code: 'invalid_state' })

		const orange = await createSolidWebp(220, 115, 30)
		const expectedOrange = await deriveAccentFromImage(orange)
		const visualPath = join(
			projectDir,
			`volumes/${volumeId}/works/${workId}/assets/style/main-visual.webp`,
		)
		await mkdir(join(visualPath, '..'), { recursive: true })
		await writeFile(visualPath, orange)

		const restored = (await runtime.registry.run(
			'work.restoreDerivedAccent',
			{ workId },
			signal,
		)) as {
			revision: string
			settings: { accent?: string; accentSource?: string }
		}
		expect(restored.settings.accent).toBe(expectedOrange)
		expect(restored.settings.accentSource).toBe('main-visual')

		const fetched = (await runtime.registry.run(
			'work.getSettings',
			{ workId },
			signal,
		)) as {
			revision: string
			settings: { accent?: string; accentSource?: string }
		}
		expect(fetched.revision).toBe(restored.revision)
		expect(fetched.settings.accent).toBe(expectedOrange)
		expect(fetched.settings.accentSource).toBe('main-visual')
	} finally {
		await runtime.shutdown()
	}
})

test('work.restoreDerivedAccent restores derived color over IPC registry when accent is unset', async () => {
	const { root, projectDir, project } = await seedWorkProject()
	project.close()

	await mkdir(join(root, 'projects'), { recursive: true })
	await writeFile(join(root, 'projects', workId), projectDir)

	const orange = await createSolidWebp(220, 115, 30)
	const expectedOrange = await deriveAccentFromImage(orange)
	const visualPath = join(
		projectDir,
		`volumes/${volumeId}/works/${workId}/assets/style/main-visual.webp`,
	)
	await mkdir(join(visualPath, '..'), { recursive: true })
	await writeFile(visualPath, orange)

	const runtime = createCreatorRuntime({
		dataDir: root,
		generation: 1,
		cipher: createTestCipher(),
		keychainAvailable: true,
	})
	const signal = new AbortController().signal
	try {
		const restored = (await runtime.registry.run(
			'work.restoreDerivedAccent',
			{ workId },
			signal,
		)) as {
			revision: string
			settings: { accent?: string; accentSource?: string }
		}
		expect(restored.settings.accent).toBe(expectedOrange)
		expect(restored.settings.accentSource).toBe('main-visual')
	} finally {
		await runtime.shutdown()
	}
})

test('finalizing and reopening style redraws main visual, updates snapshots, and respects manual accent', async () => {
	vi.stubEnv('NL_REPLAY', '')
	const root = await makeTempDir('novelive-main-visual-session-')
	const sourcePath = join(root, 'book.txt')
	await writeFile(sourcePath, '第一章 海灯\n海风吹过港口。\n')
	const imported = await importTxtProject({
		sourcePath,
		folder: root,
		title: '海灯',
		encoding: 'utf-8',
	})
	if (imported.status !== 'ready') throw new Error('Expected ready import')
	const { projectDir, workId: sessionWorkId } = imported
	{
		using seeded = await Project.open(projectDir)
		await seeded.write(
			projectFiles.style({ level: 'work', volumeId, workId: sessionWorkId }),
			{
				formatVersion,
				entries: [
					{
						id: 'style',
						status: 'candidate',
						description: '水彩插画风',
					},
				],
			},
		)
		seeded.tasks.registerWork({ workId: sessionWorkId, title: '海灯' })
		registerCards(seeded, sessionWorkId, [
			{ cardId: 'style', kind: 'style', firstChapter: false },
		])
	}

	const bluePng = await sharp({
		create: {
			width: 32,
			height: 32,
			channels: 3,
			background: { r: 25, g: 105, b: 220 },
		},
	})
		.png()
		.toBuffer()
	const redPng = await sharp({
		create: {
			width: 32,
			height: 32,
			channels: 3,
			background: { r: 220, g: 45, b: 60 },
		},
	})
		.png()
		.toBuffer()

	let imageCalls = 0
	const fetch: typeof globalThis.fetch = async (input, init) => {
		const request = new Request(input, init)
		if (request.url.includes('/images/')) {
			imageCalls++
			const bytes = imageCalls === 1 ? bluePng : redPng
			return Response.json({
				data: [{ b64_json: bytes.toString('base64') }],
			})
		}
		const body = await request.json()
		const { tools } = kernelRequest(body)
		if (tools.includes('submit_image_slots')) {
			return kernelSse('submit_image_slots', {
				subject: '港口灯塔与海面',
				pose: '自然构图',
				camera: '远景',
				lighting: '暮色柔和光线',
				mood: '宁静',
			})
		}
		if (tools.includes('submit_visual_audit')) {
			return kernelSse('submit_visual_audit', {
				identity: 1,
				anchors: 1,
				description: 1,
				style: 1,
				artifacts: 1,
				styleItems: {
					lineWeight: { pass: true, reason: '线条粗细与参考一致。' },
					skin: { pass: true, reason: '肤色与参考一致。' },
					shadowDepth: { pass: true, reason: '暗部深浅与参考一致。' },
					fragmentTexture: { pass: true, reason: '没有参考之外的碎纹理。' },
				},
				failedChecks: [],
				feedback: '',
			})
		}
		throw new Error(`Unexpected text tools: ${tools.join(', ')}`)
	}

	const config = createConfigStore(root, createTestCipher(), true)
	await config.update(configuration)

	const production = createProduction(
		root,
		config,
		{ fetch },
		() => {},
		() => {},
		{ tokens: 1_000_000, images: 20 },
	)
	try {
		await production.remember(sessionWorkId, projectDir)
		const session = await production.get(sessionWorkId)
		const snap1 = await session.finalizeCard({
			workId: sessionWorkId,
			cardId: 'style',
		})
		const mv1 = snap1.visual?.mainVisual
		expect(mv1).toBeTruthy()
		expect(mv1?.cachePath).toMatch(/^production\/[0-9a-f]{64}\.webp$/)
		expect(mv1?.createdAt).toBeGreaterThan(0)

		const lib1 = await listLibrary(root)
		expect(lib1.works[0]?.mainVisual?.src).toBe(mv1?.cachePath)
		expect(lib1.works[0]?.mainVisual?.version).toBeGreaterThan(0)

		const visualPath = `volumes/${volumeId}/works/${sessionWorkId}/assets/style/main-visual.webp`
		using pCheck1 = await Project.open(projectDir)
		const expectedBlue = await deriveAccentFromImage(
			await pCheck1.readFile(visualPath),
		)
		const work1 = await pCheck1.read(projectFiles.work(volumeId, sessionWorkId))
		expect(work1.settings.accent).toBe(expectedBlue)
		expect(work1.settings.accentSource).toBe('main-visual')
		// Reopen style & finalize again -> redraws main visual, updates cachePath + createdAt, re-derives accent
		await session.reopenCard({ workId: sessionWorkId, cardId: 'style' })
		const snap2 = await session.finalizeCard({
			workId: sessionWorkId,
			cardId: 'style',
		})
		const mv2 = snap2.visual?.mainVisual
		expect(mv2).toBeTruthy()
		expect(mv2?.cachePath).not.toBe(mv1?.cachePath)
		expect(mv2?.createdAt).toBeGreaterThan(mv1?.createdAt ?? 0)

		const lib2 = await listLibrary(root)
		expect(lib2.works[0]?.mainVisual?.src).toBe(mv2?.cachePath)

		using pCheck2 = await Project.open(projectDir)
		const expectedRed = await deriveAccentFromImage(
			await pCheck2.readFile(visualPath),
		)
		expect(expectedRed).not.toBe(expectedBlue)
		const work2 = await pCheck2.read(projectFiles.work(volumeId, sessionWorkId))
		expect(work2.settings.accent).toBe(expectedRed)
		expect(work2.settings.accentSource).toBe('main-visual')

		// Now set a manual accent via saveSettings -> reopen + finalize must NOT override manual accent
		const rev = pCheck2.database
			.prepare('SELECT settings_rev FROM work WHERE work_id = ?')
			.get(sessionWorkId) as { settings_rev: number }
		const { contentRevision } = await import(
			'../../packages/creator/src/editor/history/storage'
		)
		await saveSettings(pCheck2, volumeId, {
			workId: sessionWorkId,
			revision: contentRevision([rev.settings_rev, work2.settings]),
			settings: { ...work2.settings, accent: '#228855' },
		})

		await session.reopenCard({ workId: sessionWorkId, cardId: 'style' })
		await session.finalizeCard({ workId: sessionWorkId, cardId: 'style' })
		using pCheck3 = await Project.open(projectDir)
		const work3 = await pCheck3.read(projectFiles.work(volumeId, sessionWorkId))
		expect(work3.settings.accent).toBe('#228855')
		expect(work3.settings.accentSource).toBe('manual')
	} finally {
		await production.close()
	}
})
