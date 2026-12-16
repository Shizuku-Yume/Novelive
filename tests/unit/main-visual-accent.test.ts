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
import { createCreatorRuntime } from '../../packages/creator/src/app/host'
import { applyDerivedAccent } from '../../packages/creator/src/editor/rules/settings'
import {
	deriveAccentFromImage,
	deriveAccentFromPixels,
} from '../../packages/creator/src/models/image'
import { Project } from '../../packages/creator/src/project'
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
	project.registerWork({ workId, title: '海灯' })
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
