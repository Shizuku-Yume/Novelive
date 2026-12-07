import { mkdir, mkdtemp, rm, stat, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { compile } from '@earendil-works/pi-schema'
import {
	defaultWorkSettings,
	formatVersion,
	projectFiles,
	workSettingsSchema,
} from '@novelive/format/model'
import sharp from 'sharp'
import { afterEach, expect, test } from 'vitest'
import { contentRevision } from '../../packages/creator/src/editor/history/storage'
import {
	applyDerivedAccent,
	restoreDerivedAccent,
	saveSettings,
} from '../../packages/creator/src/editor/rules/settings'
import {
	deriveAccentFromImage,
	deriveAccentFromPixels,
} from '../../packages/creator/src/pipeline/art/accent'
import { Project } from '../../packages/creator/src/project'
import { listLibrary } from '../../packages/creator/src/project/library'

const workId = 'a1b2c3d4-1111-4222-8333-444455556666'
const volumeId = 'v0001'
const chapterId = 'ch0001'
const validSettings = compile(workSettingsSchema)

const tempDirs: string[] = []

afterEach(async () => {
	await Promise.all(
		tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })),
	)
})

async function makeTempDir(prefix: string) {
	const dir = await mkdtemp(join(tmpdir(), prefix))
	tempDirs.push(dir)
	return dir
}

function makePixels(
	width: number,
	height: number,
	fill: [number, number, number, number],
): Uint8Array {
	const buf = new Uint8Array(width * height * 4)
	for (let i = 0; i < width * height; i++) {
		buf[i * 4] = fill[0]
		buf[i * 4 + 1] = fill[1]
		buf[i * 4 + 2] = fill[2]
		buf[i * 4 + 3] = fill[3]
	}
	return buf
}

function hexToRgb(hex: string): [number, number, number] {
	const raw = hex.slice(1)
	return [
		Number.parseInt(raw.slice(0, 2), 16),
		Number.parseInt(raw.slice(2, 4), 16),
		Number.parseInt(raw.slice(4, 6), 16),
	]
}

async function solidWebp(r: number, g: number, b: number) {
	return sharp({
		create: {
			width: 48,
			height: 27,
			channels: 3,
			background: { r, g, b },
		},
	})
		.webp()
		.toBuffer()
}

async function seedProject(options?: {
	accent?: string
	accentSource?: 'main-visual' | 'manual'
	seriesStyle?: boolean
}) {
	const root = await makeTempDir('novelive-vd12-accent-')
	const projectDir = join(root, 'project')
	const project = await Project.create(projectDir, {
		formatVersion,
		seriesId: 'series-1',
		title: '风铃记',
		volumeIds: [volumeId],
	})
	project.tasks.registerWork({ workId, title: '风铃记' })
	await project.write(projectFiles.volume(volumeId), {
		formatVersion,
		volumeId,
		title: '第一卷',
		workIds: [workId],
	})
	await project.write(projectFiles.work(volumeId, workId), {
		formatVersion,
		workId,
		title: '风铃记',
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
	await project.writeFile(projectFiles.chapterText(chapterId), '风铃轻响。\n')
	if (options?.seriesStyle) {
		await project.write(projectFiles.style({ level: 'series' }), {
			formatVersion,
			entries: [
				{
					id: 'series-style',
					status: 'confirmed',
					description: '清透赛璐璐',
				},
			],
		})
	}
	return { root, projectDir, project }
}

test('colour derivation is deterministic, selects dominant saturated hue, handles grayscale and near-empty images, and satisfies workSettingsSchema', async () => {
	// 1. Multi-hue competition: 65% teal vs 20% magenta vs 15% gray -> teal wins
	const w = 20
	const h = 10
	const total = w * h
	const multi = makePixels(w, h, [160, 160, 160, 255])
	for (let i = 0; i < Math.floor(total * 0.65); i++) {
		multi[i * 4] = 20
		multi[i * 4 + 1] = 175
		multi[i * 4 + 2] = 170
		multi[i * 4 + 3] = 255
	}
	for (let i = Math.floor(total * 0.65); i < Math.floor(total * 0.85); i++) {
		multi[i * 4] = 210
		multi[i * 4 + 1] = 45
		multi[i * 4 + 2] = 155
		multi[i * 4 + 3] = 255
	}

	const derived1 = deriveAccentFromPixels(multi, w, h)
	const derived2 = deriveAccentFromPixels(multi, w, h)
	expect(derived1).toBe(derived2)
	const [r, g, b] = hexToRgb(derived1)
	expect(g).toBeGreaterThan(r)
	expect(b).toBeGreaterThan(r)

	// 2. Grayscale images -> defined deterministic neutral fallback
	const grayMid = deriveAccentFromPixels(
		makePixels(8, 8, [120, 120, 120, 255]),
		8,
		8,
	)
	const grayBright = deriveAccentFromPixels(
		makePixels(8, 8, [245, 245, 245, 255]),
		8,
		8,
	)
	expect(grayMid).toBe(
		deriveAccentFromPixels(makePixels(8, 8, [120, 120, 120, 255]), 8, 8),
	)
	expect(grayBright).toMatch(/^#[0-9a-f]{6}$/)

	// 3. Near-empty / empty / transparent images -> defined fallback
	const empty0 = deriveAccentFromPixels(new Uint8Array(0), 0, 0)
	const nearEmptyAlpha = deriveAccentFromPixels(
		makePixels(4, 4, [250, 30, 30, 10]),
		4,
		4,
	)
	const transparentWebp = await sharp({
		create: {
			width: 16,
			height: 16,
			channels: 4,
			background: { r: 0, g: 0, b: 0, alpha: 0 },
		},
	})
		.webp()
		.toBuffer()
	const emptyWebpDerived = await deriveAccentFromImage(transparentWebp)
	expect(empty0).toBe(nearEmptyAlpha)
	expect(emptyWebpDerived).toBe(empty0)

	// 4. Every derived output is valid under workSettingsSchema
	for (const accent of [
		derived1,
		grayMid,
		grayBright,
		empty0,
		nearEmptyAlpha,
		emptyWebpDerived,
	]) {
		expect(
			validSettings.check({
				...defaultWorkSettings(),
				accent,
				accentSource: 'main-visual',
			}),
		).toBe(true)
	}
})

test('manual-wins, clearing accent, redraw overwrite, and restore-derived work across settings and series-level main visual', async () => {
	const { root, projectDir, project } = await seedProject({ seriesStyle: true })
	const emerald = await solidWebp(25, 165, 95)
	const amber = await solidWebp(220, 145, 30)
	const seriesMainVisual = join(projectDir, 'assets/style/main-visual.webp')
	try {
		const emeraldAccent = await deriveAccentFromImage(emerald)
		const amberAccent = await deriveAccentFromImage(amber)
		expect(emeraldAccent).not.toBe(amberAccent)

		// Unset -> derived writes accent + main-visual source
		const initial = await applyDerivedAccent(project, volumeId, workId, emerald)
		expect(initial.updated).toBe(true)
		expect(initial.settings?.accent).toBe(emeraldAccent)
		expect(initial.settings?.accentSource).toBe('main-visual')

		// Redraw while currently derived -> overwrites accent
		const redrawn = await applyDerivedAccent(project, volumeId, workId, amber)
		expect(redrawn.updated).toBe(true)
		expect(redrawn.settings?.accent).toBe(amberAccent)
		expect(redrawn.settings?.accentSource).toBe('main-visual')

		// Manual edit flips accentSource to 'manual'
		const rev1 = (
			project.database
				.prepare('SELECT settings_rev FROM work WHERE work_id = ?')
				.get(workId) as { settings_rev: number }
		).settings_rev
		const work1 = await project.read(projectFiles.work(volumeId, workId))
		const manual = await saveSettings(project, volumeId, {
			workId,
			revision: contentRevision([rev1, work1.settings]),
			settings: { ...work1.settings, accent: '#6a4c93' },
		})
		expect(manual.settings.accent).toBe('#6a4c93')
		expect(manual.settings.accentSource).toBe('manual')

		// Redraw while manual -> skipped (manual wins)
		const skipped = await applyDerivedAccent(project, volumeId, workId, emerald)
		expect(skipped.updated).toBe(false)
		const afterSkip = await project.read(projectFiles.work(volumeId, workId))
		expect(afterSkip.settings.accent).toBe('#6a4c93')
		expect(afterSkip.settings.accentSource).toBe('manual')

		// Write series-level main-visual.webp and restore derived -> flips source back & rewrites accent
		await mkdir(join(seriesMainVisual, '..'), { recursive: true })
		await writeFile(seriesMainVisual, emerald)
		const restored = await restoreDerivedAccent(project, volumeId, { workId })
		expect(restored.settings.accent).toBe(emeraldAccent)
		expect(restored.settings.accentSource).toBe('main-visual')

		// Clearing accent deletes accentSource; subsequent applyDerivedAccent populates again
		const rev2 = (
			project.database
				.prepare('SELECT settings_rev FROM work WHERE work_id = ?')
				.get(workId) as { settings_rev: number }
		).settings_rev
		const work2 = await project.read(projectFiles.work(volumeId, workId))
		const { accent: _a, accentSource: _s, ...clearedSettings } = work2.settings
		const cleared = await saveSettings(project, volumeId, {
			workId,
			revision: contentRevision([rev2, work2.settings]),
			settings: clearedSettings,
		})
		expect(cleared.settings.accent).toBeUndefined()
		expect(cleared.settings.accentSource).toBeUndefined()

		const reDerived = await applyDerivedAccent(project, volumeId, workId, amber)
		expect(reDerived.updated).toBe(true)
		expect(reDerived.settings?.accent).toBe(amberAccent)
		expect(reDerived.settings?.accentSource).toBe('main-visual')
	} finally {
		project.close()
	}

	// Library projection reflects series-level main-visual.webp and bumps src/version on replacement
	await mkdir(join(root, 'projects'), { recursive: true })
	await writeFile(join(root, 'projects', workId), projectDir)
	const lib1 = await listLibrary(root)
	expect(lib1.works[0]?.mainVisual?.src).toMatch(
		/^production\/[0-9a-f]{64}\.webp$/,
	)
	const mv1 = lib1.works[0]?.mainVisual
	expect(mv1).toBeTruthy()
	if (mv1) {
		const cached = await stat(join(root, 'cache', mv1.src))
		expect(cached.isFile()).toBe(true)
	}

	await writeFile(seriesMainVisual, amber)
	const bumped = new Date(Date.now() + 5000)
	await utimes(seriesMainVisual, bumped, bumped)
	const lib2 = await listLibrary(root)
	expect(lib2.works[0]?.mainVisual?.src).not.toBe(mv1?.src)
	expect(lib2.works[0]?.mainVisual?.version).toBeGreaterThan(mv1?.version ?? 0)
})
