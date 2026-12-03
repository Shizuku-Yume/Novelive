import { readFileSync } from 'node:fs'
import { mkdir, rename, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

/**
 * Main-process locale persistence. The renderer learns the language from the
 * config store (per-profile), but the main process builds the tray menu and
 * quit/update dialogs before the first renderer finishes loading — so the
 * language is mirrored into a tiny file next to the onboarding marker and
 * read synchronously at startup.
 */
export const supportedLocales = ['zh-CN', 'zh-TW', 'en', 'ja'] as const

export function localeFile(dir: string) {
	return join(dir, 'locale')
}

/**
 * Synchronous by design: the locale must be known before the app builds any
 * dialog or the tray — awaiting it would reintroduce the race this file
 * exists to close. Runs once at startup, before any user data exists beyond
 * this one file.
 */
export function loadPersistedLocale(dir: string): string | undefined {
	let raw: string
	try {
		raw = readFileSync(localeFile(dir), 'utf8')
	} catch {
		return undefined
	}
	const value = raw.trim()
	return (supportedLocales as readonly string[]).includes(value)
		? value
		: undefined
}

export async function persistLocale(
	dir: string,
	locale: string,
): Promise<void> {
	await mkdir(dir, { recursive: true })
	// tmp + rename: a crash mid-write must leave either the old mirror or the
	// new one, never a truncated file that silently falls back to zh-CN —
	// the exact bug class this file exists to close (IPC-15).
	const file = localeFile(dir)
	await writeFile(`${file}.tmp`, locale, 'utf8')
	await rename(`${file}.tmp`, file)
}
