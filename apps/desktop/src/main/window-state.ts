import { mkdirSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { dirname } from 'node:path'

/**
 * Persisted shell window placement. `x`/`y` may be absent (e.g. the window
 * was maximized or never moved), in which case the platform picks the
 * position and only size/maximized are restored.
 */
export type PersistedWindowBounds = {
	x?: number
	y?: number
	width: number
	height: number
	maximized?: boolean
}

type DisplayArea = { x: number; y: number; width: number; height: number }

const minVisiblePx = 100
const minWidth = 480
const minHeight = 360

function isFiniteNumber(value: unknown): value is number {
	return typeof value === 'number' && Number.isFinite(value)
}

/**
 * Validates a persisted bounds object against the displays that exist right
 * now: a window must never restore off-screen (monitor removed, resolution
 * changed, display scale changed). Returns `undefined` when nothing usable
 * is stored; otherwise returns bounds clamped so a reasonable part of the
 * window is visible on at least one display.
 */
export function validateWindowBounds(
	saved: unknown,
	displays: readonly DisplayArea[],
): PersistedWindowBounds | undefined {
	if (!saved || typeof saved !== 'object') return undefined
	const candidate = saved as Record<string, unknown>
	if (!isFiniteNumber(candidate.width) || !isFiniteNumber(candidate.height))
		return undefined
	const maximized = candidate.maximized === true
	const hasX = isFiniteNumber(candidate.x)
	const hasY = isFiniteNumber(candidate.y)
	const x = hasX ? Math.round(candidate.x as number) : undefined
	const y = hasY ? Math.round(candidate.y as number) : undefined
	const positioned = x !== undefined && y !== undefined
	const rawWidth = Math.max(minWidth, Math.round(candidate.width))
	const rawHeight = Math.max(minHeight, Math.round(candidate.height))

	const overlaps = (display: DisplayArea, width: number, height: number) => {
		if (!positioned) return false
		const overlapX =
			Math.min(x + width, display.x + display.width) - Math.max(x, display.x)
		const overlapY =
			Math.min(y + height, display.y + display.height) - Math.max(y, display.y)
		return overlapX >= minVisiblePx && overlapY >= minVisiblePx
	}
	const intersecting = positioned
		? displays.filter((display) => overlaps(display, rawWidth, rawHeight))
		: []

	// A corrupt-but-valid-huge size (hand-edited state, a scaling bug) must
	// not restore a window larger than any screen: cap the size to the
	// largest display it intersects — or the largest display at all when the
	// position is absent or lands off-screen. Multi-monitor spanning is
	// sacrificed intentionally: no legitimate workflow needs a window wider
	// than its widest screen, while an unusably huge restore is a support
	// case.
	const capPool = intersecting.length ? intersecting : displays
	const capWidth = capPool.reduce(
		(best, display) => Math.max(best, display.width),
		0,
	)
	const capHeight = capPool.reduce(
		(best, display) => Math.max(best, display.height),
		0,
	)
	const width = capWidth > 0 ? Math.min(rawWidth, capWidth) : rawWidth
	const height = capHeight > 0 ? Math.min(rawHeight, capHeight) : rawHeight

	// Maximized windows are restored onto whichever display the OS picks and
	// do not need a valid position; size still applies to the un-maximized
	// restore bounds.
	if (!positioned) return { width, height, maximized }
	if (!displays.length) return { width, height, maximized }
	if (!intersecting.length) {
		// The whole window would land off-screen on today's display layout:
		// keep only the size and let the platform center the window instead of
		// reviving the classic "window is open but invisible" support case.
		return { width, height, maximized }
	}
	return { x, y, width, height, maximized }
}

/** Reads the persisted window state file; a missing or corrupt file is no state. */
export async function loadWindowState(
	file: string,
	displays: readonly DisplayArea[],
): Promise<PersistedWindowBounds | undefined> {
	let raw: string
	try {
		raw = await readFile(file, 'utf8')
	} catch {
		return undefined
	}
	let parsed: unknown
	try {
		parsed = JSON.parse(raw)
	} catch {
		return undefined
	}
	return validateWindowBounds(parsed, displays)
}

/**
 * Atomically persists window bounds via a same-directory temp file + rename
 * so an exit mid-write (such as window close) never truncates `file`.
 */
export function saveWindowState(
	file: string,
	bounds: PersistedWindowBounds,
): void {
	mkdirSync(dirname(file), { recursive: true })
	const tmp = `${file}.${process.pid}.tmp`
	try {
		writeFileSync(tmp, JSON.stringify(bounds), 'utf8')
		renameSync(tmp, file)
	} catch (error) {
		try {
			rmSync(tmp, { force: true })
		} catch {
			// Preserve the primary write/rename failure.
		}
		throw error
	}
}
