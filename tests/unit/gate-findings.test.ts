import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, test } from 'vitest'
import { creatorCommandError } from '../../packages/creator/src/contract'
import { Project } from '../../packages/creator/src/project'
import { openProjectDatabase } from '../../packages/creator/src/project/database'
import { createPreparationProgress } from '../../packages/creator/src/project/production/progress'
import {
	crashInterruptedPreparations,
	persistPreparationStages,
	preparationSnapshot,
	writePreparationState,
} from '../../packages/creator/src/project/production/state'
import { ref, seed } from '../fixtures/project-schema/seed'

/**
 * Review-findings regression coverage for the preparation state machine and
 * the confirm-visual gate (task 01 polish round). Each test names the
 * finding it pins: the failing behavior must reproduce without the fix.
 */

let directory: string
let project: Project

beforeEach(async () => {
	directory = await mkdtemp(join(tmpdir(), 'novelive-gate-findings-'))
	const root = join(directory, 'project')
	await seed(root)
	project = await Project.open(root)
})
afterEach(async () => {
	project.close()
	await rm(directory, { recursive: true, force: true })
})

test('finding 6: creatorCommandError preserves the original message as detail', () => {
	// A filesystem failure must name its cause — the ENOENT text rides the
	// message field after the localized prefix instead of collapsing into
	// the bare internal sentence.
	const enoent = Object.assign(
		new Error('ENOENT: no such file or directory, open /project/x.webp'),
		{ code: 'ENOENT' },
	)
	const failure = creatorCommandError(enoent)
	// 'ENOENT' is not a wire code, so the collapse path applies — but the
	// detail survives in the message instead of being swallowed.
	expect(failure.code).toBe('internal')
	expect(failure.message).toContain('ENOENT')
	const collapsed = creatorCommandError(
		new TypeError('Cannot read properties of undefined'),
	)
	expect(collapsed.code).toBe('internal')
	expect(collapsed.message).toContain('创作端命令失败')
	expect(collapsed.message).toContain('Cannot read properties of undefined')
	// No stack trace may cross: Error.message carries none, so nothing after
	// the first line can appear.
	expect(collapsed.message).not.toContain('    at ')
	// A proper command error passes through untouched.
	const typed = creatorCommandError({
		code: 'invalid_config',
		message: '先处理确认点',
	})
	expect(typed).toEqual({ code: 'invalid_config', message: '先处理确认点' })
	// An error without any message keeps the bare prefix only.
	expect(creatorCommandError(new Error()).message).toBe('创作端命令失败')
})

test('finding 6: persisted preparation errors keep the humanizable detail', () => {
	writePreparationState(project, ref.workId, { status: 'running' })
	const failure = creatorCommandError(
		new Error(
			'ENOENT: no such file or directory, open source/chapters/ch1.txt',
		),
	)
	writePreparationState(project, ref.workId, {
		status: 'failed',
		failedStage: 'preview',
		error: failure,
	})
	const snapshot = preparationSnapshot(project, ref.workId, undefined)
	expect(snapshot?.error?.code).toBe('internal')
	expect(snapshot?.error?.message).toContain('ENOENT')
})

test('finding 7: a blocked work shows its own persisted rows, not the shared reporter counters', () => {
	// The blocked work never reached screening: its own persisted detail is
	// the little it did before parking.
	const own = createPreparationProgress()
	own.begin('preview', 9)
	for (let i = 0; i < 3; i++) own.advance('preview')
	writePreparationState(project, ref.workId, {
		status: 'blocked',
		blocked: { kind: 'visual-owner', workId: 'owner' },
	})
	persistPreparationStages(project, ref.workId, own.stages())
	// The shared series reporter is meanwhile counting other volumes'
	// synthesis — those counters must not land on the blocked work's panel.
	const shared = createPreparationProgress()
	shared.begin('preview', 9)
	for (let i = 0; i < 9; i++) shared.advance('preview')
	shared.begin('synthesis', 0)
	for (let i = 0; i < 5; i++) shared.advance('synthesis')
	const snapshot = preparationSnapshot(project, ref.workId, () =>
		shared.stages(),
	)
	expect(snapshot?.status).toBe('blocked')
	const synthesis = snapshot?.stages.find((stage) => stage.id === 'synthesis')
	// Persisted rows win: synthesis never ran for this work.
	expect(synthesis).toBeUndefined()
	const preview = snapshot?.stages.find((stage) => stage.id === 'preview')
	expect(preview).toMatchObject({ done: 3, total: 9 })
	// A running (not blocked) work still takes the live reporter.
	writePreparationState(project, ref.workId, { status: 'running' })
	const live = preparationSnapshot(project, ref.workId, () => shared.stages())
	expect(live?.stages.find((stage) => stage.id === 'synthesis')?.done).toBe(5)
})

test('finding 9: session insert orders queue positions with the same MAX+1 as registerWork', () => {
	// registerWork already wrote position 1 for the seeded work. The
	// session-open INSERT OR IGNORE a second work must land at MAX+1 — not
	// the 0 the old constant wrote — and re-opening must not move it.
	project.database
		.prepare(
			`INSERT OR IGNORE INTO work (work_id, title, queue_pos, created_at)
			SELECT ?, ?, COALESCE(MAX(queue_pos), 0) + 1, ? FROM work`,
		)
		.run('second-work', '第二卷', 100)
	const first = project.database
		.prepare('SELECT queue_pos AS pos FROM work WHERE work_id = ?')
		.get(ref.workId) as { pos: number }
	const second = project.database
		.prepare('SELECT queue_pos AS pos FROM work WHERE work_id = ?')
		.get('second-work') as { pos: number }
	expect(first.pos).toBe(1)
	expect(second.pos).toBe(2)
	expect(second.pos).toBeGreaterThan(first.pos)
	// Idempotence: the same insert again keeps the position.
	project.database
		.prepare(
			`INSERT OR IGNORE INTO work (work_id, title, queue_pos, created_at)
			SELECT ?, ?, COALESCE(MAX(queue_pos), 0) + 1, ? FROM work`,
		)
		.run('second-work', '第二卷', 200)
	expect(
		(
			project.database
				.prepare('SELECT queue_pos AS pos FROM work WHERE work_id = ?')
				.get('second-work') as { pos: number }
		).pos,
	).toBe(2)
})

test('finding 10: migration v13 is idempotent on a database that already carries the stages column', async () => {
	// Recreate the pre-release window: a database at user_version 12 whose
	// preparation_state table already has the stages column through the
	// store's defensive ensureSchema. Opening it must not die on the
	// duplicate-column ALTER.
	// A database created with the current full schema carries the stages
	// column from birth; pinning its user_version back to 12 reproduces the
	// pre-release window exactly: column present, chain still owes v13.
	const path = join(directory, 'migrated.db')
	{
		const db = openProjectDatabase(path, true)
		db.exec('PRAGMA user_version = 12')
		db.close()
	}
	// The reopen must not throw — v13 sees the column and skips its ALTER.
	const reopened = openProjectDatabase(path, false)
	const version = reopened.prepare('PRAGMA user_version').get() as {
		user_version: number
	}
	expect(version.user_version).toBeGreaterThanOrEqual(13)
	reopened.close()
	// A v12 database WITHOUT the column still receives it through the chain.
	const plain = join(directory, 'plain.db')
	{
		const db = openProjectDatabase(plain, true)
		db.exec('PRAGMA user_version = 12')
		db.exec('ALTER TABLE preparation_state DROP COLUMN stages')
		db.close()
	}
	const upgraded = openProjectDatabase(plain, false)
	const columns = upgraded
		.prepare("SELECT name FROM pragma_table_info('preparation_state')")
		.all()
		.map((row) => String(Object.values(row as object)[0]))
	expect(columns).toContain('stages')
	upgraded.close()
})

test('finding 6/7 support: crash recovery and stopped rows keep stages detail intact', () => {
	writePreparationState(project, ref.workId, { status: 'running' })
	const progress = createPreparationProgress()
	progress.begin('candidates', 3)
	progress.advance('candidates')
	persistPreparationStages(project, ref.workId, progress.stages())
	expect(crashInterruptedPreparations(project)).toEqual([ref.workId])
	const snapshot = preparationSnapshot(project, ref.workId, undefined)
	expect(snapshot).toMatchObject({ status: 'stopped', stopReason: 'crashed' })
	expect(
		snapshot?.stages.find((stage) => stage.id === 'candidates'),
	).toMatchObject({ done: 1, total: 3 })
})
