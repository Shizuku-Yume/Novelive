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
	clearGroupFailure,
	clearStaleGroupFailures,
	finalizeCard,
	firstChapterReady,
	hasGroupFailure,
	isCardFinal,
	latestVersion,
	listVersions,
	markCurrentVersion,
	markGroupPermanentFailure,
	prepareRedraw,
	readGroupFailures,
	readWorkbenchState,
	registerCards,
	reopenCard,
	reopenStaleCount,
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
		'visual_group_failure',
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

test('prepareRedraw tolerates a missing base for empty groups and supplies the default note', async () => {
	// 空组重试（W2-04 后端）：首批整组失败/崩溃后组没有任何候选版本——
	// 指定的基底必然不存在，但这不是调用方错误：返回无基底形状（首批
	// 语义），note 缺省时后端代写事实描述（直进模型提示词，UI 不代写）。
	using project = await Project.open(root)
	registerStyleAndEmilia(project)
	finalizeCard(project, ref.workId, 'style')
	// 不 seedVersion——组是空的。
	const empty = prepareRedraw(project, ref.workId, {
		cardId: 'emilia',
		costumeId: 'default',
		baseVersion: 1,
		baseCandidateIndex: 1,
		note: '',
		count: 2,
	})
	expect(empty.cachePath).toBeUndefined()
	expect(empty.note).toBe('重出这套造型的候选')
	// 创作者写了意见时原样采用（trim 后非空）。
	const withNote = prepareRedraw(project, ref.workId, {
		cardId: 'emilia',
		costumeId: 'default',
		baseVersion: 1,
		baseCandidateIndex: 1,
		note: ' 换一种姿势 ',
		count: 2,
	})
	expect(withNote.cachePath).toBeUndefined()
	expect(withNote.note).toBe('换一种姿势')
	// 组已有版本后：未知基底恢复为调用方错误（空 note 也恢复门禁）。
	seedVersion(project)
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
		failCode(() =>
			prepareRedraw(project, ref.workId, {
				cardId: 'emilia',
				costumeId: 'default',
				baseVersion: 1,
				baseCandidateIndex: 1,
				note: '',
				count: 2,
			}),
		),
	).toBe('invalid_config')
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

test('reopening a character card marks its drawn assets stale and counts them beforehand', async () => {
	using project = await Project.open(root)
	registerStyleAndEmilia(project)
	seedVersion(project, 'emilia')
	finalizeCard(project, ref.workId, 'style')
	finalizeCard(project, ref.workId, 'emilia')
	// 章节开工后的 asset 行：emilia 的立绘基准与表情差分（三段键）、
	// 画了 emilia 的 CG、subaru 的立绘与一张地点背景（后三者不该翻）。
	const insert = project.database.prepare(
		`INSERT INTO asset (work_id, asset_key, kind, status, depicts)
		VALUES (?, ?, ?, ?, ?)`,
	)
	insert.run(ref.workId, 'emilia/default/neutral', 'base', 'drawn', null)
	insert.run(ref.workId, 'emilia/default/smile', 'variant', 'drawn', null)
	insert.run(
		ref.workId,
		'cg-reunion',
		'cg',
		'drawn',
		JSON.stringify({ characters: ['emilia'] }),
	)
	insert.run(
		ref.workId,
		'cg-pin',
		'cg',
		'drawn',
		JSON.stringify({ characters: ['emilia/default'] }),
	)
	insert.run(ref.workId, 'subaru/default/neutral', 'base', 'drawn', null)
	insert.run(ref.workId, 'garden/default', 'base', 'drawn', null)
	insert.run(ref.workId, 'emilia/default/angry', 'variant', 'pending', null)
	// 计数与翻行同一查询：重开前 4 张（基准+差分+两张 CG），pending/地点/
	// 其他角色不计。
	expect(reopenStaleCount(project, ref.workId, 'emilia')).toBe(4)
	expect(reopenStaleCount(project, ref.workId, 'subaru')).toBe(1)
	reopenCard(project, ref.workId, 'emilia')
	const status = (key: string) =>
		project.database
			.prepare('SELECT status FROM asset WHERE work_id = ? AND asset_key = ?')
			.get(ref.workId, key)?.status
	expect(status('emilia/default/neutral')).toBe('stale')
	expect(status('emilia/default/smile')).toBe('stale')
	expect(status('cg-reunion')).toBe('stale')
	expect(status('cg-pin')).toBe('stale')
	expect(status('subaru/default/neutral')).toBe('drawn')
	expect(status('garden/default')).toBe('drawn')
	expect(status('emilia/default/angry')).toBe('pending')
	// 翻完后计数归零（没有剩余 drawn 行可翻）——确认框的 0 走无计数文案。
	expect(reopenStaleCount(project, ref.workId, 'emilia')).toBe(0)
})

test('reopening the style card stales every character asset but no locations', async () => {
	using project = await Project.open(root)
	registerStyleAndEmilia(project)
	seedVersion(project, 'emilia')
	seedVersion(project, 'subaru')
	finalizeCard(project, ref.workId, 'style')
	finalizeCard(project, ref.workId, 'emilia')
	finalizeCard(project, ref.workId, 'subaru')
	const insert = project.database.prepare(
		`INSERT INTO asset (work_id, asset_key, kind, status, depicts)
		VALUES (?, ?, ?, ?, ?)`,
	)
	insert.run(ref.workId, 'emilia/default/neutral', 'base', 'drawn', null)
	insert.run(ref.workId, 'subaru/default/neutral', 'base', 'drawn', null)
	insert.run(
		ref.workId,
		'cg-both',
		'cg',
		'drawn',
		JSON.stringify({ characters: ['emilia', 'subaru'] }),
	)
	insert.run(ref.workId, 'garden/default', 'base', 'drawn', null)
	// 画风卡按全部角色卡并集计数：两张立绘 + 一张 CG（CG 只算一次）。
	expect(reopenStaleCount(project, ref.workId, 'style')).toBe(3)
	reopenCard(project, ref.workId, 'style')
	const status = (key: string) =>
		project.database
			.prepare('SELECT status FROM asset WHERE work_id = ? AND asset_key = ?')
			.get(ref.workId, key)?.status
	expect(status('emilia/default/neutral')).toBe('stale')
	expect(status('subaru/default/neutral')).toBe('stale')
	expect(status('cg-both')).toBe('stale')
	expect(status('garden/default')).toBe('drawn')
})

test('prepareRedraw exempts the style sample group from the style-final gate', async () => {
	using project = await Project.open(root)
	registerStyleAndEmilia(project)
	// 画风未定稿：角色造型候选仍被门禁挡住……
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
	// ……但兜底样张组（cardId 'style' + costumeId 'sample'）豁免——它的全部
	// 意义就是画风未定稿时的画风探索。
	seedVersion(project, 'style', 'sample', [
		{
			cachePath: 'candidates/style/sample/v1/aabbccddeeff.webp',
			source: 'batch',
		},
	])
	expect(
		prepareRedraw(project, ref.workId, {
			cardId: 'style',
			costumeId: 'sample',
			baseVersion: 1,
			baseCandidateIndex: 1,
			note: '线条再细一点',
			count: 2,
		}).cachePath,
	).toBe('candidates/style/sample/v1/aabbccddeeff.webp')
})

test('migrating a pre-19 database adds visual_group_failure', async () => {
	{
		using db = new DatabaseSync(join(root, projectFiles.database))
		db.exec('DROP TABLE visual_group_failure;')
		db.exec('PRAGMA user_version = 18')
	}
	using reopened = await Project.open(root)
	expect(
		reopened.database.prepare('PRAGMA user_version').get()?.user_version,
	).toBe(projectDatabaseVersion)
	registerStyleAndEmilia(reopened)
	markGroupPermanentFailure(reopened, ref.workId, {
		cardId: 'emilia',
		costumeId: 'default',
		reason: 'unsupported',
		message: '不支持透明底',
		failedCount: 3,
		modelKey: '["m1","openai"]',
	})
	expect(readGroupFailures(reopened, ref.workId)).toHaveLength(1)
})

test('permanent group failure markers persist across reopen, overwrite on re-failure, and clear by group or model change', async () => {
	{
		using project = await Project.open(root)
		// 未注册卡时静默跳过，不在外键层炸掉批次。
		markGroupPermanentFailure(project, ref.workId, {
			cardId: 'unknown',
			costumeId: 'default',
			reason: 'unsupported',
			message: 'ignored',
			failedCount: 1,
			modelKey: '["m1","openai"]',
		})
		expect(readGroupFailures(project, ref.workId)).toEqual([])

		registerStyleAndEmilia(project)
		markGroupPermanentFailure(project, ref.workId, {
			cardId: 'emilia',
			costumeId: 'default',
			reason: 'content_policy',
			message: '触发审核拦截',
			failedCount: 3,
			modelKey: '["m1","openai"]',
		})
		markGroupPermanentFailure(project, ref.workId, {
			cardId: 'subaru',
			costumeId: 'casual',
			reason: 'unsupported',
			message: '不支持透明底',
			failedCount: 2,
			modelKey: '["m2","seedream"]',
		})
	}

	// 重开工程：持久标记、failedCount、modelKey 全部保留。
	using reopened = await Project.open(root)
	expect(hasGroupFailure(reopened, ref.workId, 'emilia', 'default')).toBe(true)
	expect(hasGroupFailure(reopened, ref.workId, 'emilia', 'dress')).toBe(false)
	expect(readGroupFailures(reopened, ref.workId)).toEqual(
		expect.arrayContaining([
			expect.objectContaining({
				cardId: 'emilia',
				costumeId: 'default',
				reason: 'content_policy',
				message: '触发审核拦截',
				failedCount: 3,
				modelKey: '["m1","openai"]',
			}),
			expect.objectContaining({
				cardId: 'subaru',
				costumeId: 'casual',
				reason: 'unsupported',
				message: '不支持透明底',
				failedCount: 2,
				modelKey: '["m2","seedream"]',
			}),
		]),
	)

	// 再次永久性失败覆写同一组（ON CONFLICT DO UPDATE）。
	markGroupPermanentFailure(reopened, ref.workId, {
		cardId: 'emilia',
		costumeId: 'default',
		reason: 'unsupported',
		message: '新模型仍不支持透明底',
		failedCount: 2,
		modelKey: '["m2","seedream"]',
	})
	const updated = readGroupFailures(reopened, ref.workId).find(
		(item) => item.cardId === 'emilia' && item.costumeId === 'default',
	)
	expect(updated).toMatchObject({
		reason: 'unsupported',
		message: '新模型仍不支持透明底',
		failedCount: 2,
		modelKey: '["m2","seedream"]',
	})

	// 换模型清理陈旧标记：只清与当前模型不同的组；模型一致的组保留。
	markGroupPermanentFailure(reopened, ref.workId, {
		cardId: 'emilia',
		costumeId: 'dress',
		reason: 'content_policy',
		message: '旧模型审核拒绝',
		failedCount: 3,
		modelKey: '["m1","openai"]',
	})
	const clearedByModel = clearStaleGroupFailures(
		reopened,
		ref.workId,
		'["m2","seedream"]',
	)
	expect(clearedByModel).toEqual([{ cardId: 'emilia', costumeId: 'dress' }])
	expect(hasGroupFailure(reopened, ref.workId, 'emilia', 'dress')).toBe(false)
	expect(hasGroupFailure(reopened, ref.workId, 'emilia', 'default')).toBe(true)
	expect(hasGroupFailure(reopened, ref.workId, 'subaru', 'casual')).toBe(true)

	// 按组清除（手动重画成功路径）：只清目标组。
	clearGroupFailure(reopened, ref.workId, 'emilia', 'default')
	expect(hasGroupFailure(reopened, ref.workId, 'emilia', 'default')).toBe(false)
	expect(hasGroupFailure(reopened, ref.workId, 'subaru', 'casual')).toBe(true)
})
