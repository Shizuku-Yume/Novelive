import { ipcMain } from 'electron'
import en from '../../../../packages/ui/src/locales/en/main.json'
import ja from '../../../../packages/ui/src/locales/ja/main.json'
import zhTW from '../../../../packages/ui/src/locales/zh-TW/main.json'
import { loadPersistedLocale, persistLocale } from './locale-store'

const tables: Record<string, Record<string, string>[]> = {
	'zh-TW': [zhTW],
	en: [en],
	ja: [ja, en],
}
let locale = 'zh-CN'
let storeDir: string | undefined
const listeners = new Set<() => void>()
const gate = Promise.withResolvers<void>()

export const languageReady = (timeout: number) =>
	Promise.race([
		gate.promise,
		new Promise((resolve) => setTimeout(resolve, timeout)),
	])

export const msg = (key: string) => key

export function t(key: string, values: Record<string, unknown> = {}) {
	const text = tables[locale]?.map((table) => table[key]).find(Boolean) ?? key
	return text.replace(/\{\{(\w+)\}\}/g, (_, name) => String(values[name]))
}

export function onLanguage(listener: () => void) {
	listeners.add(listener)
}

/**
 * Applies the locale persisted next to the onboarding marker. Must run
 * synchronously before the app builds the tray menu or any dialog — awaiting
 * it would reopen exactly the race this fixes (tray/quit/update dialogs in
 * Chinese for a user who picked another language).
 */
export function initLocale(userDataDir: string) {
	storeDir = userDataDir
	const persisted = loadPersistedLocale(userDataDir)
	if (persisted && persisted !== locale) locale = persisted
}

ipcMain.on('novelive:language', (_event, value: unknown) => {
	if (typeof value !== 'string') return
	if (value !== 'zh-CN' && !(value in tables)) return
	gate.resolve()
	if (storeDir)
		// The mirror file is a cache of the config-store language; a failed
		// write degrades to next-launch-fallback, not to a user-facing error,
		// so it is logged rather than propagated into the IPC channel.
		persistLocale(storeDir, value).catch((error: unknown) =>
			console.error('Novelive could not persist the locale mirror', error),
		)
	if (value === locale) return
	locale = value
	for (const listener of listeners) listener()
})
