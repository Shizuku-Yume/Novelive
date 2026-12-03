import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import {
	loadPersistedLocale,
	localeFile,
	persistLocale,
} from '../../apps/desktop/src/main/locale-store'

describe('locale-store', () => {
	let dir: string
	beforeEach(async () => {
		dir = await mkdtemp(join(tmpdir(), 'novelive-locale-'))
	})
	afterEach(async () => {
		await rm(dir, { recursive: true, force: true })
	})

	it('returns undefined when no locale was ever persisted', () => {
		expect(loadPersistedLocale(dir)).toBeUndefined()
	})

	it('round-trips a persisted locale', async () => {
		await persistLocale(dir, 'ja')
		expect(loadPersistedLocale(dir)).toBe('ja')
	})

	it('persists next to the onboarding marker in the user data dir', async () => {
		await persistLocale(dir, 'en')
		expect(localeFile(dir)).toBe(join(dir, 'locale'))
		expect(loadPersistedLocale(dir)).toBe('en')
	})

	it('rejects values outside the supported locale set', async () => {
		await writeFile(localeFile(dir), 'fr-FR', 'utf8')
		expect(loadPersistedLocale(dir)).toBeUndefined()
	})

	it('rejects corrupt content rather than guessing', async () => {
		await writeFile(localeFile(dir), '\x00\xff random bytes', 'utf8')
		expect(loadPersistedLocale(dir)).toBeUndefined()
	})

	it('tolerates trailing newline in the file', async () => {
		await writeFile(localeFile(dir), 'zh-TW\n', 'utf8')
		expect(loadPersistedLocale(dir)).toBe('zh-TW')
	})
})
