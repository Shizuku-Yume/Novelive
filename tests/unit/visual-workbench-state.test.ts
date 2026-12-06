import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, beforeEach, expect, test } from 'vitest'
import { Project } from '../../packages/creator/src/project'
import { projectDatabaseVersion } from '../../packages/creator/src/project/database'
import {
	addCandidateVersion,
	type CandidateSource,
	finalizeCard,
	firstChapterReady,
	isCardFinal,
	latestVersion,
	listVersions,
	markCurrentVersion,
	prepareRedraw,
	readWorkbenchState,
	registerCards,
	reopenCard,
	resolveVersionCandidate,
	styleFinal,
} from '../../packages/creator/src/project/visual-workbench'
import { projectFiles } from '../../packages/format/src/model'
import { ref, seed } from '../fixtures/project-schema/seed'

/**
 * 视觉设定工作台的状态与版本（visual-direction 任务 06；契约
 * .workflow/evidence/visual-direction/task06/contract.md）：草稿/定稿、
 * 候选版本历史、修改意见、恢复旧版与画风门禁。只覆盖状态层——
 * 出图批次与安装由 session 集成测试负责。
 */

let directory: string
let root: string
beforeEach(async () => {
	directory = await mkdtemp(join(tmpdir(), 'novelive-visual-workbench-'))
	root = join(directory, 'project')
	await seed(root)
})
afterEach(async () => {
	await rm(directory, { recursive: true, force: true })
})

function registerStyleAndEmilia(project: Project) {
	registerCards(project, ref.workId, [
		{ cardId: 'style', kind: 'style' },
		{ cardId: 'emilia', kind: 'character', firstChapter: true },
		{ cardId: 'subaru', kind: 'character', firstChapter: true },
	])
}

function seedVersion(
	project: Project,
	cardId = 'emilia',
	costumeId = 'default',
	entries: readonly {
		cachePath: string
		source: CandidateSource
		candidateIndex?: number
	}[] = [
		{
			cachePath: `candidates/characters/${cardId}/${costumeId}/costume-1.webp`,
			source: 'batch',
		},
	],
	note?: string,
	base?: { version: number; candidateIndex: number },
) {
	return addCandidateVersion(project, ref.workId, {
		cardId,
		costumeId,
		entries,
		note,
		base,
	})
}

/** workbenchFail 抛的是 {code, message} 普通对象（不是 Error 实例），
 * toThrowError 只认 Error——同步捕获后按形状断言。 */
function failCode(run: () => unknown): string {
	try {
		run()
	} catch (error) {
		return (error as { code: string }).code
	}
	throw new Error('预期抛错却正常返回')
}

test('migration creates the workbench tables at version 17 with foreign keys intact', async () => {
	using project = await Project.open(root)
	const db = project.database
	expect(db.prepare('PRAGMA user_version').get()?.user_version).toBe(
		projectDatabaseVersion,
	)
	for (const table of [
		'visual_card',
		'visual_candidate',
		'visual_note',
		'visual_current',
	])
		expect(
			db.prepare('SELECT name FROM sqlite_master WHERE name = ?').get(table)
				?.name,
		).toBe(table)
	expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([])
})

test('registerCards upserts without overwriting a finalized status', async () => {
	using project = await Project.open(root)
	registerStyleAndEmilia(project)
	finalizeCard(project, ref.workId, 'style')
	expect(isCardFinal(project, ref.workId, 'style')).toBe(true)
	// 重启重跑准备：同样的注册再来一遍，定稿状态不丢；firstChapter 跟随刷新。
	registerCards(project, ref.workId, [
		{ cardId: 'style', kind: 'style' },
		{ cardId: 'emilia', kind: 'character', firstChapter: false },
	])
	const state = readWorkbenchState(project, ref.workId)
	expect(state.cards.find((card) => card.cardId === 'style')?.status).toBe(
		'final',
	)
	expect(
		state.cards.find((card) => card.cardId === 'emilia')?.firstChapter,
	).toBe(false)
})

test('character finalize is gated on the finalized style card', async () => {
	using project = await Project.open(root)
	registerStyleAndEmilia(project)
	seedVersion(project)
	expect(failCode(() => finalizeCard(project, ref.workId, 'emilia'))).toBe(
		'visual_style_not_final',
	)
	finalizeCard(project, ref.workId, 'style')
	finalizeCard(project, ref.workId, 'emilia')
	expect(isCardFinal(project, ref.workId, 'emilia')).toBe(true)
})

test('character finalize requires at least one candidate version', async () => {
	using project = await Project.open(root)
	registerStyleAndEmilia(project)
	finalizeCard(project, ref.workId, 'style')
	expect(failCode(() => finalizeCard(project, ref.workId, 'emilia'))).toBe(
		'invalid_config',
	)
})

test('finalize is idempotent and unknown cards reject', async () => {
	using project = await Project.open(root)
	registerStyleAndEmilia(project)
	finalizeCard(project, ref.workId, 'style')
	finalizeCard(project, ref.workId, 'style') // 重开不是错误
	expect(failCode(() => finalizeCard(project, ref.workId, 'nobody'))).toBe(
		'invalid_config',
	)
})

test('firstChapterReady requires the style and every first-chapter character', async () => {
	using project = await Project.open(root)
	registerStyleAndEmilia(project)
	seedVersion(project, 'emilia')
	seedVersion(project, 'subaru')
	expect(firstChapterReady(project, ref.workId)).toBe(false)
	finalizeCard(project, ref.workId, 'style')
	expect(firstChapterReady(project, ref.workId)).toBe(false)
	finalizeCard(project, ref.workId, 'emilia')
	expect(firstChapterReady(project, ref.workId)).toBe(false)
	finalizeCard(project, ref.workId, 'subaru')
	expect(firstChapterReady(project, ref.workId)).toBe(true)
	expect(styleFinal(project, ref.workId)).toBe(true)
})

test('reopening the style cascades every character card back to draft', async () => {
	using project = await Project.open(root)
	registerStyleAndEmilia(project)
	seedVersion(project, 'emilia')
	seedVersion(project, 'subaru')
	finalizeCard(project, ref.workId, 'style')
	finalizeCard(project, ref.workId, 'emilia')
	finalizeCard(project, ref.workId, 'subaru')
	const cascaded = reopenCard(project, ref.workId, 'style')
	expect(cascaded.sort()).toEqual(['emilia', 'subaru'])
	expect(isCardFinal(project, ref.workId, 'style')).toBe(false)
	expect(isCardFinal(project, ref.workId, 'emilia')).toBe(false)
	expect(firstChapterReady(project, ref.workId)).toBe(false)
})

test('reopening a character card leaves the style and other cards final', async () => {
	using project = await Project.open(root)
	registerStyleAndEmilia(project)
	seedVersion(project, 'emilia')
	seedVersion(project, 'subaru')
	finalizeCard(project, ref.workId, 'style')
	finalizeCard(project, ref.workId, 'emilia')
	finalizeCard(project, ref.workId, 'subaru')
	expect(reopenCard(project, ref.workId, 'emilia')).toEqual([])
	expect(isCardFinal(project, ref.workId, 'emilia')).toBe(false)
	expect(isCardFinal(project, ref.workId, 'style')).toBe(true)
	expect(isCardFinal(project, ref.workId, 'subaru')).toBe(true)
})

test('candidate versions accumulate with notes and base links; history survives restore', async () => {
	using project = await Project.open(root)
	registerStyleAndEmilia(project)
	expect(seedVersion(project)).toBe(1)
	const second = seedVersion(
		project,
		'emilia',
		'default',
		[
			{
				cachePath: 'candidates/characters/emilia/default/v2/1.webp',
				source: 'redraw' as const,
			},
			{
				cachePath: 'candidates/characters/emilia/default/v2/2.webp',
				source: 'redraw' as const,
			},
		],
		'脸型再柔和一点',
		{ version: 1, candidateIndex: 1 },
	)
	expect(second).toBe(2)
	expect(latestVersion(project, ref.workId, 'emilia', 'default')).toBe(2)
	const versions = listVersions(project, ref.workId, 'emilia', 'default')
	expect(versions).toHaveLength(2)
	expect(versions[1].note).toBe('脸型再柔和一点')
	expect(versions[1].base).toEqual({ version: 1, candidateIndex: 1 })
	expect(versions[1].candidates).toHaveLength(2)
	// 修改意见进时间线。
	const state = readWorkbenchState(project, ref.workId)
	expect(state.notes).toHaveLength(1)
	expect(state.notes[0]).toMatchObject({
		cardId: 'emilia',
		costumeId: 'default',
		note: '脸型再柔和一点',
	})
	// 恢复旧版只动指针：版本历史一行不少。
	markCurrentVersion(project, ref.workId, {
		cardId: 'emilia',
		costumeId: 'default',
		version: 1,
		candidateIndex: 1,
	})
	const after = readWorkbenchState(project, ref.workId)
	const group = after.groups.find(
		(item) => item.cardId === 'emilia' && item.costumeId === 'default',
	)
	expect(group?.versions).toHaveLength(2)
	expect(group?.current).toEqual({ version: 1, candidateIndex: 1 })
})

test('prepareRedraw validates the style gate, the note and the base candidate', async () => {
	using project = await Project.open(root)
	registerStyleAndEmilia(project)
	seedVersion(project)
	expect(
		failCode(() =>
			prepareRedraw(project, ref.workId, {
				cardId: 'emilia',
				costumeId: 'default',
				baseVersion: 1,
				baseCandidateIndex: 1,
				note: '改',
				count: 2,
			}),
		),
	).toBe('visual_style_not_final')
	finalizeCard(project, ref.workId, 'style')
	expect(
		failCode(() =>
			prepareRedraw(project, ref.workId, {
				cardId: 'emilia',
				costumeId: 'default',
				baseVersion: 1,
				baseCandidateIndex: 1,
				note: '  ',
				count: 2,
			}),
		),
	).toBe('invalid_config')
	expect(
		failCode(() =>
			prepareRedraw(project, ref.workId, {
				cardId: 'emilia',
				costumeId: 'default',
				baseVersion: 9,
				baseCandidateIndex: 1,
				note: '改',
				count: 2,
			}),
		),
	).toBe('invalid_config')
	expect(
		prepareRedraw(project, ref.workId, {
			cardId: 'emilia',
			costumeId: 'default',
			baseVersion: 1,
			baseCandidateIndex: 1,
			note: '改',
			count: 2,
		}).cachePath,
	).toBe('candidates/characters/emilia/default/costume-1.webp')
})

test('resolveVersionCandidate returns the stored path and rejects unknown versions', async () => {
	using project = await Project.open(root)
	registerStyleAndEmilia(project)
	seedVersion(project)
	expect(
		resolveVersionCandidate(project, ref.workId, {
			cardId: 'emilia',
			costumeId: 'default',
			version: 1,
			candidateIndex: 1,
		}).cachePath,
	).toBe('candidates/characters/emilia/default/costume-1.webp')
	expect(
		failCode(() =>
			resolveVersionCandidate(project, ref.workId, {
				cardId: 'emilia',
				costumeId: 'default',
				version: 1,
				candidateIndex: 4,
			}),
		),
	).toBe('invalid_config')
})

test('state readout groups versions per costume and reports gates', async () => {
	using project = await Project.open(root)
	registerStyleAndEmilia(project)
	seedVersion(project, 'emilia', 'default')
	seedVersion(project, 'emilia', 'dress', [
		{
			cachePath: 'candidates/characters/emilia/dress/costume-1.webp',
			source: 'batch' as const,
		},
	])
	finalizeCard(project, ref.workId, 'style')
	const state = readWorkbenchState(project, ref.workId)
	expect(state.gates.styleFinal).toBe(true)
	expect(state.gates.firstChapterReady).toBe(false)
	const costumes = state.groups
		.filter((group) => group.cardId === 'emilia')
		.map((group) => group.costumeId)
		.sort()
	expect(costumes).toEqual(['default', 'dress'])
})

test('migrating a pre-17 database adds the workbench tables', async () => {
	// beforeEach 的 seed 已按当前版本建库。模拟旧工程：删掉工作台表
	// 并回退 user_version，重开应走迁移补表。
	{
		using db = new DatabaseSync(join(root, projectFiles.database))
		db.exec(
			'DROP TABLE visual_current; DROP TABLE visual_note; DROP TABLE visual_candidate; DROP TABLE visual_card;',
		)
		db.exec('PRAGMA user_version = 16')
	}
	using reopened = await Project.open(root)
	expect(
		reopened.database.prepare('PRAGMA user_version').get()?.user_version,
	).toBe(projectDatabaseVersion)
	registerStyleAndEmilia(reopened)
	expect(readWorkbenchState(reopened, ref.workId).cards).toHaveLength(3)
})
