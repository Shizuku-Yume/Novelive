import { mkdir, rm, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { afterEach, beforeEach, expect, test } from 'vitest'
import { createCreatorRuntime } from '../../packages/creator/src/app/host'
import {
	bibleRevision,
	getBible,
} from '../../packages/creator/src/bible/editing'
import { confirmBibleBatch } from '../../packages/creator/src/bible/editing/patch'
import { readBible } from '../../packages/creator/src/bible/patch'
import type { CreatorFrame } from '../../packages/creator/src/contract'
import { Project } from '../../packages/creator/src/project'
import { formatVersion, projectFiles } from '../../packages/format/src/model'
import { ref, scope, seed } from '../fixtures/project-schema/seed'
import { tempdir } from '../fixtures/tempdir'
import { createTestCipher } from '../fixtures/test-cipher'

let directory: string
let project: Project
const input = { workId: ref.workId, volumeId: ref.volumeId }

beforeEach(async () => {
	directory = join(await tempdir('novelive-confirm-batch-'), 'project')
	await seed(directory)
	project = await Project.open(directory)
})
afterEach(async () => {
	project.close()
	await rm(dirname(directory), { recursive: true, force: true })
})

/**
 * 干净候选 fixture：种子里的 traveler 候选版本带着 conflict 标记（与已确认
 * 版本并存），按契约属于「未决冲突」、永远不可确认。这个 helper 把它换成
 * 一条干净的候选角色，并加一条候选地点，得到一批可确认的无冲突候选。
 */
async function seedCleanCandidates() {
	await project.write(projectFiles.character(scope, 'traveler'), {
		formatVersion,
		entries: [
			{ id: 'traveler', name: '旅人', aliases: [], status: 'confirmed' },
		],
	})
	await project.write(projectFiles.character(scope, 'witch'), {
		formatVersion,
		entries: [{ id: 'witch', name: '魔女', aliases: [], status: 'candidate' }],
	})
	await project.write(projectFiles.location(scope, 'room'), {
		formatVersion,
		entries: [
			{
				id: 'room',
				name: '空屋',
				status: 'candidate',
				description: '风吹过的空屋',
			},
		],
	})
}

test('clean candidates produce zero pending proposals and accurate unreviewedCount', async () => {
	await seedCleanCandidates()
	const view = await getBible(project, input)
	expect(view.proposalIds).toEqual([])
	expect(view.proposals).toEqual([])
	expect(view.conflictCount).toBe(0)
	expect(view.unreviewedCount).toBe(3)
	const again = await getBible(project, input)
	expect(again.proposalIds).toEqual([])
	expect(again.unreviewedCount).toBe(3)
})

test('confirmBatch confirms explicit clean candidates in one write', async () => {
	await seedCleanCandidates()
	const revision = bibleRevision(await readBible(project))
	const result = await confirmBibleBatch(project, {
		...input,
		expectedRevision: revision,
		entries: [
			{ kind: 'characters', id: 'witch' },
			{ kind: 'locations', id: 'room' },
			{ kind: 'glossary', id: 'door' },
		],
	})
	expect(result.confirmedCount).toBe(3)
	expect(result.skippedConflictIds).toEqual([])
	expect(result.revision).not.toBe(revision)
	const after = await readBible(project)
	expect(after.character.find((entry) => entry.id === 'witch')?.status).toBe(
		'confirmed',
	)
	expect(after.location.find((entry) => entry.id === 'room')?.status).toBe(
		'confirmed',
	)
	expect(after.glossary.find((entry) => entry.id === 'door')?.status).toBe(
		'confirmed',
	)
	expect(bibleRevision(after)).toBe(result.revision)
	// 一批只写一张确认卡。
	const rows = project.database
		.prepare(
			"SELECT kind FROM session_entry WHERE session_id IN (SELECT session_id FROM session WHERE work_id = ?) AND json_extract(content_json,'$.card.title')='确认设定条目'",
		)
		.all(ref.workId)
	expect(rows).toHaveLength(1)
})

test('confirmBatch without entries confirms all unreviewed candidates across categories', async () => {
	await seedCleanCandidates()
	const revision = bibleRevision(await readBible(project))
	const result = await confirmBibleBatch(project, {
		...input,
		expectedRevision: revision,
	})
	expect(result.confirmedCount).toBe(3)
	expect(result.skippedConflictIds).toEqual([])
	const after = await readBible(project)
	for (const entry of [
		...after.character,
		...after.location,
		...after.glossary,
	])
		expect(entry.status).toBe('confirmed')
})

test('confirmBatch with category confirms only that category', async () => {
	await seedCleanCandidates()
	const revision = bibleRevision(await readBible(project))
	const result = await confirmBibleBatch(project, {
		...input,
		expectedRevision: revision,
		category: 'glossary',
	})
	expect(result.confirmedCount).toBe(1)
	const after = await readBible(project)
	expect(after.glossary.find((entry) => entry.id === 'door')?.status).toBe(
		'confirmed',
	)
	// 其他分类的候选不受影响。
	expect(after.character.find((entry) => entry.id === 'witch')?.status).toBe(
		'candidate',
	)
	expect(after.location.find((entry) => entry.id === 'room')?.status).toBe(
		'candidate',
	)
})

test('confirmBatch rejects a stale expectedRevision without writing anything', async () => {
	await seedCleanCandidates()
	const before = await readBible(project)
	await expect(
		confirmBibleBatch(project, {
			...input,
			expectedRevision: 'not-the-current-revision',
		}),
	).rejects.toMatchObject({ code: 'stale_revision' })
	expect(await readBible(project)).toEqual(before)
	expect(
		project.database
			.prepare(
				"SELECT COUNT(*) AS n FROM session_entry WHERE json_extract(content_json,'$.card.title')='确认设定条目'",
			)
			.get(),
	).toEqual({ n: 0 })
})

test('confirmBatch skips entries with unresolved conflicts and reports their ids', async () => {
	await seedCleanCandidates()
	const bible = await readBible(project)
	const witch = bible.character.find((entry) => entry.id === 'witch')
	if (!witch) throw new Error('Missing witch candidate')
	await project.write(projectFiles.character(scope, 'witch'), {
		formatVersion,
		entries: [{ ...witch, name: '大魔女', conflict: '名讳冲突' }],
	})
	const view = await getBible(project, input)
	expect(view.conflictCount).toBe(1)
	const revision = bibleRevision(await readBible(project))
	const confirmed = await confirmBibleBatch(project, {
		...input,
		expectedRevision: revision,
		entries: [
			{ kind: 'characters', id: 'witch' },
			{ kind: 'locations', id: 'room' },
		],
	})
	expect(confirmed.skippedConflictIds).toEqual(['witch'])
	expect(confirmed.confirmedCount).toBe(1)
	const after = await readBible(project)
	// witch 保持候选（冲突未处置），room 被确认。
	expect(after.character.find((entry) => entry.id === 'witch')?.status).toBe(
		'candidate',
	)
	expect(after.location.find((entry) => entry.id === 'room')?.status).toBe(
		'confirmed',
	)
})

test('confirmBatch skips candidates coexisting with a confirmed version', async () => {
	// 种子里 traveler 的候选版本与已确认版本并存且带冲突标记——它本质
	// 就是一条未裁决的冲突候选，批量确认不得盲目提升它（会写出两个同 id
	// 的已确认条目）。
	const revision = bibleRevision(await readBible(project))
	const result = await confirmBibleBatch(project, {
		...input,
		expectedRevision: revision,
		entries: [
			{ kind: 'characters', id: 'traveler' },
			{ kind: 'glossary', id: 'door' },
		],
	})
	expect(result.skippedConflictIds).toContain('traveler')
	expect(result.confirmedCount).toBe(1)
	const after = await readBible(project)
	const versions = after.character.filter((entry) => entry.id === 'traveler')
	expect(versions.filter((entry) => entry.status === 'confirmed')).toHaveLength(
		1,
	)
})

test('confirmBatch with nothing to confirm succeeds with unchanged revision and no change card', async () => {
	// 全部条目都已确认时确认全量：零提升是成功空操作，不少写、不发事件
	// 需要的修订号也不变。
	await project.write(projectFiles.glossary(scope), {
		formatVersion,
		entries: [
			{
				id: 'door',
				status: 'confirmed',
				original: '木门',
				written: '木门',
				category: '物品',
			},
		],
	})
	await project.write(projectFiles.character(scope, 'traveler'), {
		formatVersion,
		entries: [
			{ id: 'traveler', name: '旅人', aliases: [], status: 'confirmed' },
		],
	})
	const revision = bibleRevision(await readBible(project))
	const result = await confirmBibleBatch(project, {
		...input,
		expectedRevision: revision,
	})
	expect(result).toEqual({
		revision,
		confirmedCount: 0,
		skippedConflictIds: [],
	})
	expect(
		project.database
			.prepare(
				"SELECT COUNT(*) AS n FROM session_entry WHERE json_extract(content_json,'$.card.title')='确认设定条目'",
			)
			.get(),
	).toEqual({ n: 0 })
})
test('confirmBatch treats already-confirmed and missing entries in an explicit list as silent no-ops', async () => {
	// 原始种子里 traveler 有一个与已确认版本并存的冲突候选版本——请求它
	// 进 skippedConflictIds；完全不存在的 id 与已是已确认的条目则静默跳过
	// （不进任何输出列表）。door 是干净候选，正常确认。
	const revision = bibleRevision(await readBible(project))
	// 先把 door 以外的干扰项排除：确认 door 后它就不再是候选，重复请求
	// 同一批时它变成静默无操作——这里分两步验证幂等性。
	const first = await confirmBibleBatch(project, {
		...input,
		expectedRevision: revision,
		entries: [
			{ kind: 'characters', id: 'traveler' }, // 冲突并存候选 → skip
			{ kind: 'characters', id: 'missing' }, // 不存在 → 静默
			{ kind: 'glossary', id: 'door' }, // 干净候选 → 确认
		],
	})
	expect(first.confirmedCount).toBe(1)
	expect(first.skippedConflictIds).toEqual(['traveler'])
	// 第二次用新修订号重放同一批：door 已确认（静默无操作）、missing 仍
	// 不存在、traveler 仍是冲突并存候选——只有 traveler 进 skipped。
	const replay = await confirmBibleBatch(project, {
		...input,
		expectedRevision: first.revision,
		entries: [
			{ kind: 'characters', id: 'traveler' },
			{ kind: 'characters', id: 'missing' },
			{ kind: 'glossary', id: 'door' },
		],
	})
	expect(replay.confirmedCount).toBe(0)
	expect(replay.skippedConflictIds).toEqual(['traveler'])
	expect(replay.revision).toBe(first.revision)
})

test('bible.confirmBatch through the runtime publishes exactly one bible.changed event with reason confirm', async () => {
	const projectDir = directory
	const dataDir = dirname(projectDir)
	await mkdir(join(dataDir, 'projects'), { recursive: true })
	await writeFile(join(dataDir, 'projects', ref.workId), projectDir)
	await seedCleanCandidates()
	const frames: CreatorFrame[] = []
	const runtime = createCreatorRuntime({
		dataDir,
		generation: 1,
		cipher: createTestCipher(),
		keychainAvailable: true,
		onEvent: (frame) => frames.push(frame),
	})
	try {
		const revision = bibleRevision(await readBible(project))
		const result = await runtime.registry.run(
			'bible.confirmBatch',
			{
				workId: ref.workId,
				volumeId: ref.volumeId,
				expectedRevision: revision,
			},
			new AbortController().signal,
		)
		expect(result).toMatchObject({ confirmedCount: 3 })
		const events = frames.flatMap((frame) =>
			frame.type === 'event' ? [frame.envelope.event] : [],
		)
		const changed = events.filter((event) => event.type === 'bible.changed')
		expect(changed).toHaveLength(1)
		if (changed[0]?.type === 'bible.changed') {
			expect(changed[0].payload.workId).toBe(ref.workId)
			expect(changed[0].payload.volumeId).toBe(ref.volumeId)
			expect(changed[0].payload.reason).toBe('confirm')
		}
	} finally {
		await runtime.shutdown()
	}
})

test('bible.confirmBatch through the runtime publishes no event when nothing was confirmed', async () => {
	const projectDir = directory
	const dataDir = dirname(projectDir)
	await mkdir(join(dataDir, 'projects'), { recursive: true })
	await writeFile(join(dataDir, 'projects', ref.workId), projectDir)
	// 全部确认好的设定集：没有可确认的候选。
	await project.write(projectFiles.glossary(scope), {
		formatVersion,
		entries: [
			{
				id: 'door',
				status: 'confirmed',
				original: '木门',
				written: '木门',
				category: '物品',
			},
		],
	})
	await project.write(projectFiles.character(scope, 'traveler'), {
		formatVersion,
		entries: [
			{ id: 'traveler', name: '旅人', aliases: [], status: 'confirmed' },
		],
	})
	const frames: CreatorFrame[] = []
	const runtime = createCreatorRuntime({
		dataDir,
		generation: 1,
		cipher: createTestCipher(),
		keychainAvailable: true,
		onEvent: (frame) => frames.push(frame),
	})
	try {
		const revision = bibleRevision(await readBible(project))
		await runtime.registry.run(
			'bible.confirmBatch',
			{
				workId: ref.workId,
				volumeId: ref.volumeId,
				expectedRevision: revision,
			},
			new AbortController().signal,
		)
		const events = frames.flatMap((frame) =>
			frame.type === 'event' ? [frame.envelope.event] : [],
		)
		expect(
			events.filter((event) => event.type === 'bible.changed'),
		).toHaveLength(0)
	} finally {
		await runtime.shutdown()
	}
})
