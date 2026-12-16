import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { CapabilityHandlerModule, HostHandlerContext } from './types'

export const eventsHostModule: CapabilityHandlerModule<HostHandlerContext> = {
	capability: 'events',
	register(registry, ctx) {
		registry.register('events.list', async ({ scope, scopeId, afterSeq }) => ({
			...ctx.events.list(scopeId, afterSeq, scope),
			snapshot:
				scope === 'app' ? { ready: true, generation: ctx.generation } : null,
		}))

		if (process.env.NL_E2E === '1') {
			registry.register('debug.sqliteSmoke', async () => {
				// Lazy-loaded only in E2E smoke mode.
				const { DatabaseSync } = await import('node:sqlite')
				const directory = await mkdtemp(join(tmpdir(), 'novelive-sqlite-'))
				try {
					using db = new DatabaseSync(join(directory, 'smoke.sqlite'))
					const journalMode = db
						.prepare('PRAGMA journal_mode = WAL')
						.get()?.journal_mode
					assert.equal(journalMode, 'wal')
					db.exec('CREATE TABLE smoke (value INTEGER NOT NULL)')
					db.prepare('INSERT INTO smoke (value) VALUES (?)').run(1)
					const value = db.prepare('SELECT value FROM smoke').get()?.value
					assert.equal(value, 1)
					return { ok: true, journalMode, value } as const
				} finally {
					await rm(directory, { recursive: true, force: true })
				}
			})
			registry.register('debug.sharpSmoke', async () => {
				// Lazy-loaded only in E2E smoke mode.
				const { default: sharp } = await import('sharp')
				const png = await sharp({
					create: { width: 2, height: 2, channels: 3, background: '#ffffff' },
				})
					.png()
					.toBuffer()
				const decoded = await sharp(png).raw().toBuffer()
				return {
					ok: decoded.length === 12 && decoded.every((byte) => byte === 255),
				}
			})
		}
	},
}
