import { readFileSync } from 'node:fs'
import {
	mkdir,
	mkdtemp,
	readdir,
	readFile,
	rm,
	writeFile,
} from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import {
	loadWindowState,
	saveWindowState,
	validateWindowBounds,
} from '../../apps/desktop/src/main/window-state'

const display = { x: 0, y: 0, width: 1920, height: 1080 }
const secondDisplay = { x: 1920, y: 0, width: 1920, height: 1080 }

describe('validateWindowBounds', () => {
	it('accepts normal on-screen bounds with position', () => {
		expect(
			validateWindowBounds({ x: 100, y: 80, width: 1080, height: 720 }, [
				display,
			]),
		).toEqual({ x: 100, y: 80, width: 1080, height: 720, maximized: false })
	})

	it('drops the position when the window would restore entirely off-screen', () => {
		// The classic case: the second monitor the window lived on is gone.
		const result = validateWindowBounds(
			{ x: 2500, y: 200, width: 1080, height: 720 },
			[display],
		)
		expect(result).toEqual({ width: 1080, height: 720, maximized: false })
		expect(result).not.toHaveProperty('x')
		expect(result).not.toHaveProperty('y')
	})

	it('keeps bounds that still intersect the remaining display', () => {
		// Partly off-screen is fine — the user can see and grab the window.
		const result = validateWindowBounds(
			{ x: 1700, y: 100, width: 1080, height: 720 },
			[display],
		)
		expect(result).toMatchObject({ x: 1700, y: 100 })
	})

	it('keeps bounds intersecting either display in a multi-monitor layout', () => {
		expect(
			validateWindowBounds({ x: 2200, y: 100, width: 1080, height: 720 }, [
				display,
				secondDisplay,
			]),
		).toMatchObject({ x: 2200, y: 100 })
	})

	it('drops a position that only grazes the screen edge below the visible threshold', () => {
		// 70px visible horizontally — less than the 100px minimum needed to
		// reasonably grab or even notice the window.
		const result = validateWindowBounds(
			{ x: 1850, y: 100, width: 480, height: 720 },
			[display],
		)
		expect(result).not.toHaveProperty('x')
		const offEdge = validateWindowBounds(
			{ x: -460, y: 100, width: 480, height: 720 },
			[display],
		)
		// -460 + 480 = 20px overlap on the left edge — below threshold.
		expect(offEdge).not.toHaveProperty('x')
	})

	it('clamps absurd sizes up to the minimum window size', () => {
		const result = validateWindowBounds(
			{ x: 10, y: 10, width: 12, height: 9 },
			[display],
		)
		expect(result).toMatchObject({ width: 480, height: 360 })
	})

	it('caps a corrupt-but-valid huge size down to the intersecting display', () => {
		const result = validateWindowBounds(
			{ x: 0, y: 0, width: 99999, height: 99999 },
			[display],
		)
		expect(result).toMatchObject({ width: 1920, height: 1080 })
	})

	it('caps the size even when the position is dropped or absent', () => {
		// Off-screen position → position dropped, but the size cap still
		// applies against the largest display there is.
		const offscreen = validateWindowBounds(
			{ x: -9000, y: -9000, width: 99999, height: 6000 },
			[display],
		)
		expect(offscreen).toMatchObject({ width: 1920, height: 1080 })
		expect(offscreen?.x).toBeUndefined()
		const unpositioned = validateWindowBounds(
			{ width: 99999, height: 6000, maximized: true },
			[display],
		)
		expect(unpositioned).toMatchObject({ width: 1920, height: 1080 })
	})

	it('caps against the largest intersecting display, not the smallest', () => {
		// The window straddles both displays; the cap follows the largest one
		// it actually overlaps rather than shrinking it onto the smaller.
		const result = validateWindowBounds(
			{ x: 1900, y: 10, width: 4000, height: 900 },
			[display, secondDisplay],
		)
		expect(result).toMatchObject({ width: 1920, height: 900 })
	})

	it('preserves the maximized flag and restores size without a position', () => {
		expect(
			validateWindowBounds({ width: 1200, height: 800, maximized: true }, [
				display,
			]),
		).toEqual({ width: 1200, height: 800, maximized: true })
	})

	it('rejects corrupt or incomplete state', () => {
		for (const corrupt of [
			null,
			undefined,
			'junk',
			42,
			{},
			{ x: 1, y: 2 },
			{ width: Number.NaN, height: 700 },
			{ width: 800, height: Number.POSITIVE_INFINITY },
		])
			expect(validateWindowBounds(corrupt, [display])).toBeUndefined()
	})
})

describe('loadWindowState / saveWindowState', () => {
	let dir: string
	beforeEach(async () => {
		dir = await mkdtemp(join(tmpdir(), 'novelive-window-state-'))
	})
	afterEach(async () => {
		await rm(dir, { recursive: true, force: true })
	})

	it('round-trips persisted bounds through the JSON file', async () => {
		const file = join(dir, 'window-state.json')
		saveWindowState(file, {
			x: 30,
			y: 40,
			width: 1280,
			height: 800,
			maximized: true,
		})
		expect(JSON.parse(await readFile(file, 'utf8'))).toMatchObject({
			width: 1280,
		})
		expect(await loadWindowState(file, [display])).toEqual({
			width: 1280,
			height: 800,
			maximized: true,
			// 30,40 is on-screen for a 1280×800 window on a 1920×1080 display.
			x: 30,
			y: 40,
		})
	})

	it('treats a missing file as no state rather than an error', async () => {
		expect(
			await loadWindowState(join(dir, 'absent.json'), [display]),
		).toBeUndefined()
	})

	it('treats a corrupt file as no state rather than crashing startup', async () => {
		const file = join(dir, 'window-state.json')
		await writeFile(file, '{not json', 'utf8')
		expect(await loadWindowState(file, [display])).toBeUndefined()
	})

	it('applies display validation while loading', async () => {
		const file = join(dir, 'window-state.json')
		saveWindowState(file, {
			x: 4000,
			y: 4000,
			width: 1080,
			height: 720,
		})
		const loaded = await loadWindowState(file, [display])
		expect(loaded).not.toHaveProperty('x')
		expect(loaded).toMatchObject({ width: 1080, height: 720 })
	})

	it('overwrites atomically without leaving temp files or truncating on failure', async () => {
		const file = join(dir, 'window-state.json')
		saveWindowState(file, { x: 10, y: 20, width: 700, height: 500 })
		expect(JSON.parse(readFileSync(file, 'utf8'))).toMatchObject({
			width: 700,
			height: 500,
		})
		saveWindowState(file, { x: 30, y: 40, width: 900, height: 600 })
		expect(JSON.parse(readFileSync(file, 'utf8'))).toMatchObject({
			width: 900,
			height: 600,
		})
		expect(await readdir(dir)).toEqual(['window-state.json'])

		// Blocking the temp file path must leave the prior target file intact.
		const tmpPath = `${file}.${process.pid}.tmp`
		await mkdir(tmpPath)
		expect(() =>
			saveWindowState(file, { x: 50, y: 60, width: 1000, height: 700 }),
		).toThrow()
		expect(JSON.parse(readFileSync(file, 'utf8'))).toMatchObject({
			width: 900,
			height: 600,
		})
		await rm(tmpPath, { recursive: true, force: true })

		// A rename failure must clean up the temp file it created.
		const dirTarget = join(dir, 'dir-target')
		await mkdir(dirTarget)
		expect(() =>
			saveWindowState(dirTarget, { x: 0, y: 0, width: 800, height: 600 }),
		).toThrow()
		expect(await readdir(dir)).toEqual(['dir-target', 'window-state.json'])
	})
})
