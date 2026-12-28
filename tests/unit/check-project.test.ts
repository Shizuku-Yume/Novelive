import { spawnSync } from 'node:child_process'
import {
	copyFileSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	statSync,
	writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { projectFiles } from '@novelive/format/model'
import { afterEach, beforeEach, expect, it } from 'vitest'
import { applyManualBibleEdit } from '../../packages/creator/src/domain/bible/write'
import type { DomainProject } from '../../packages/creator/src/domain/project'
import { makeProject, volumeId } from '../fixtures/crew-decisions'
import {
	scope,
	workA as workId,
	workPath,
} from '../fixtures/work-packages/series'

let root: string
let project: DomainProject
beforeEach(async () => {
	root = join(mkdtempSync(join(tmpdir(), 'novelive #检查-')), 'project')
	project = await makeProject(root)
})
afterEach(() => {
	project?.close()
	rmSync(dirname(root), { recursive: true, force: true })
})

function snapshot() {
	return readdirSync(root, { recursive: true, encoding: 'utf8' })
		.sort()
		.map((name) => {
			const path = join(root, name)
			const stat = statSync(path, { bigint: true })
			return [name, stat.ctimeNs, stat.isFile() ? readFileSync(path) : null]
		})
}
function scan(exitCode: number) {
	const before = snapshot()
	const result = spawnSync(
		process.execPath,
		['scripts/check-project.mjs', root],
		{ encoding: 'utf8' },
	)
	expect(snapshot()).toEqual(before)
	expect(result.status, result.stderr + result.stdout).toBe(exitCode)
	expect(result.stdout + result.stderr).not.toContain('本作私有信息')
	const report = JSON.parse(result.stdout)
	expect(report.complete).toBe(exitCode !== 2)
	return report.findings
}

it('checks a closed project without creating SQLite sidecars or migrating v1', () => {
	project.database.exec('PRAGMA user_version=1')
	project.close()
	expect(scan(0)).toEqual([])
})

it('checks referenced scenes in an open project without touching the project', () => {
	expect(scan(0)).toEqual([])
	const ref = { volumeId, workId, chapterId: 'ch-2' }
	const sceneId = '12345678'
	const path = projectFiles.scene(ref, sceneId)
	rmSync(join(root, path))
	expect(scan(1)).toEqual([
		expect.objectContaining({ code: 'missing-scene', path, ...ref, sceneId }),
	])
})

it.each(['../本作私有信息', 'invalid1', 12345678])(
	'rejects an invalid scene ID without using it as a path: %s',
	async (id) => {
		const file = projectFiles.chapter({ volumeId, workId, chapterId: 'ch-1' })
		const chapter = await project.read(file)
		project.close()
		writeFileSync(
			join(root, file.path),
			JSON.stringify({ ...chapter, sceneIds: [id] }),
		)
		expect(scan(2)).toEqual([
			expect.objectContaining({
				code: 'invalid-list',
				path: file.path,
				field: 'sceneIds',
			}),
		])
	},
)

it('uses committed WAL rows without modifying even an open project or its shared memory', () => {
	project.database.exec(
		'PRAGMA wal_checkpoint(TRUNCATE); UPDATE chapter SET seq=3-seq',
	)
	expect(scan(1)).toContainEqual(
		expect.objectContaining({
			code: 'chapter-order',
			path: workPath,
			chapterId: 'ch-2',
			actualChapterId: 'ch-1',
		}),
	)
})

it('reads a detached WAL without recreating shared memory or silently ignoring an unreadable WAL', () => {
	project.database.exec(
		'PRAGMA wal_checkpoint(TRUNCATE); UPDATE chapter SET seq=3-seq',
	)
	const db = join(root, 'project.db')
	const main = readFileSync(db)
	const wal = readFileSync(`${db}-wal`)
	project.close()
	writeFileSync(db, main)
	writeFileSync(`${db}-wal`, wal)
	expect(scan(1)).toContainEqual(
		expect.objectContaining({ code: 'chapter-order' }),
	)
	writeFileSync(`${db}-wal`, wal.subarray(0, 12))
	expect(scan(2)).toContainEqual(
		expect.objectContaining({
			classification: 'unknown',
			path: 'project.db-wal',
		}),
	)
})
it('finds missing physical targets even when a chapter file was moved and removed from the old work list', async () => {
	const target = 'vol-nonexistent'
	const chapterId = 'ch-1'
	const old = projectFiles.chapter({ volumeId, workId, chapterId }).path
	const moved = projectFiles.chapter({
		volumeId: target,
		workId,
		chapterId,
	}).path
	mkdirSync(dirname(join(root, moved)), { recursive: true })
	copyFileSync(join(root, old), join(root, moved))
	rmSync(join(root, old))
	const file = projectFiles.work(volumeId, workId)
	await project.write(file, {
		...(await project.read(file)),
		chapterIds: ['ch-2'],
	})
	project.database
		.prepare('UPDATE chapter SET volume_id=? WHERE chapter_id=?')
		.run(target, chapterId)
	project.close()
	expect(scan(1)).toEqual(
		expect.arrayContaining([
			expect.objectContaining({
				code: 'missing-target',
				chapterId,
				volumeId: target,
				workId,
			}),
			expect.objectContaining({
				code: 'missing-document',
				path: `volumes/${target}/volume.json`,
			}),
			expect.objectContaining({
				code: 'missing-document',
				path: projectFiles.work(target, workId).path,
			}),
		]),
	)
})

it('finds a gap in seq left by reordering with a duplicate chapter', () => {
	project.database.exec(
		"UPDATE chapter SET seq=CASE chapter_id WHEN 'ch-1' THEN 3 ELSE 2 END",
	)
	project.close()
	expect(scan(1)).toEqual(
		expect.arrayContaining([
			expect.objectContaining({
				code: 'invalid-sequence',
				chapterId: 'ch-2',
				seq: 2,
				expected: 1,
			}),
			expect.objectContaining({
				code: 'invalid-sequence',
				chapterId: 'ch-1',
				seq: 3,
				expected: 2,
			}),
			expect.objectContaining({ code: 'chapter-order', path: workPath }),
		]),
	)
})

it('compares both membership directions independently of sequence and duplicates', () => {
	project.database.exec('UPDATE chapter SET seq=1')
	project.close()
	writeFileSync(
		join(root, workPath),
		JSON.stringify({
			formatVersion: 1,
			workId,
			chapterIds: ['ch-1', 'ch-1', 'extra'],
		}),
	)
	expect(scan(1)).toEqual(
		expect.arrayContaining([
			expect.objectContaining({
				code: 'duplicate-id',
				id: 'ch-1',
				path: workPath,
			}),
			expect.objectContaining({
				code: 'invalid-sequence',
				chapterId: 'ch-2',
				seq: 1,
			}),
			expect.objectContaining({
				code: 'missing-chapter',
				chapterId: 'ch-2',
				path: workPath,
			}),
			expect.objectContaining({
				code: 'extra-chapter',
				chapterId: 'extra',
				path: workPath,
			}),
		]),
	)
})

it('keeps logical sections under the home work and counts excluded chapters only in the DB sequence', async () => {
	const section = 'section-1'
	const file = projectFiles.work(volumeId, workId)
	await project.write(file, {
		...(await project.read(file)),
		chapterIds: ['ch-2'],
	})
	const chapter = { volumeId, workId, chapterId: 'ch-2' }
	const target = { ...chapter, volumeId: section }
	const doc = await project.read(projectFiles.chapter(chapter))
	await project.write(projectFiles.chapter(target), doc)
	for (const sceneId of doc.sceneIds)
		await project.writeFile(
			projectFiles.scene(target, sceneId),
			await project.readFile(projectFiles.scene(chapter, sceneId)),
		)
	project.database
		.prepare('UPDATE work SET outline_sections=?')
		.run(JSON.stringify([{ volumeId: section, workIds: [workId] }]))
	project.database.exec(
		"UPDATE chapter SET participates_in_adaptation=0 WHERE chapter_id='ch-1'; UPDATE chapter SET volume_id='section-1' WHERE chapter_id='ch-2'",
	)
	project.close()
	expect(scan(0)).toEqual([])
})

it.each([true, false])(
	'reports overlapping private content without claiming its origin (edit history: %s)',
	async (history) => {
		const session = project.store.createSession({
			workId,
			role: 'archivist',
			anchorKind: 'work',
			anchorId: workId,
			title: '本作私有信息',
			origin: 'user',
		})
		const entry = {
			id: 'gate',
			name: '门',
			description: '本作私有信息',
			status: 'confirmed' as const,
		}
		const series = { level: 'series' } as const
		const edit = (
			targetScope: typeof scope | typeof series,
			name: string,
			description: string,
		) =>
			applyManualBibleEdit(project, {
				collection: 'location',
				target: { volumeId, workId },
				targetScope,
				sessionId: session.sessionId,
				emitSync: history,
				entry: { ...entry, name, description },
			})
		await edit(series, '门', '系列的门')
		await edit(scope, '门', entry.description)
		expect(scan(0)).toEqual([])
		await edit(series, history ? '西门' : '门', entry.description)
		project.close()
		expect(scan(1)).toEqual([
			expect.objectContaining({
				classification: history ? 'suspected' : 'unknown',
				code: 'series-work-overlap',
				entryId: 'gate',
				fields: ['description'],
				path: projectFiles.location(series, 'gate').path,
				workPath: projectFiles.location(scope, 'gate').path,
				...(history
					? {
							history: {
								work: expect.objectContaining({ revision: 3 }),
								series: expect.objectContaining({ revision: 4 }),
							},
						}
					: {}),
			}),
		])
	},
)

it('does not replay intents or print invalid private documents', () => {
	project.database
		.prepare(
			'INSERT INTO file_write_intent (intent_id,path,content,created_at) VALUES (?,?,?,?)',
		)
		.run('pending', workPath, '本作私有信息', 1)
	project.close()
	writeFileSync(join(root, workPath), '{"本作私有信息"')
	expect(scan(2)).toEqual(
		expect.arrayContaining([
			expect.objectContaining({ code: 'pending-write' }),
			expect.objectContaining({ code: 'invalid-document', path: workPath }),
		]),
	)
})
