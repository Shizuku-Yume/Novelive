import { rm } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { afterEach, beforeEach, expect, test } from 'vitest'
import {
	bibleRevision,
	getBible,
} from '../../packages/creator/src/bible/editing'
import { patchBibleEntry } from '../../packages/creator/src/bible/editing/patch-entry'
import { keepStaleAsset } from '../../packages/creator/src/bible/staleness'
import { Project } from '../../packages/creator/src/project'
import {
	synthesisFiles,
	type VolumeSynthesis,
} from '../../packages/creator/src/synthesis'
import {
	bibleEntryBases,
	readBible,
} from '../../packages/creator/src/synthesis/patch'
import { formatVersion, projectFiles } from '../../packages/format/src/model'
import { ref, scope, seed } from '../fixtures/project-schema/seed'
import { tempdir } from '../fixtures/tempdir'

let directory: string
let project: Project
const input = { workId: ref.workId, volumeId: ref.volumeId }

beforeEach(async () => {
	directory = join(await tempdir('novelive-bible-patch-'), 'project')
	await seed(directory)
	project = await Project.open(directory)
})
afterEach(async () => {
	project.close()
	await rm(dirname(directory), { recursive: true, force: true })
})

test('bible.patch writes description fields through the audited path', async () => {
	const before = await readBible(project)
	const revision = bibleRevision(before)
	const result = await patchBibleEntry(project, {
		...input,
		category: 'characters',
		entryId: 'traveler',
		expectedRevision: revision,
		changes: { personality: '沉稳而谨慎' },
	})
	expect(result.revision).not.toBe(revision)
	const after = await readBible(project)
	const traveler = after.character.find(
		(entry) => entry.id === 'traveler' && entry.status === 'confirmed',
	)
	expect(traveler?.personality).toBe('沉稳而谨慎')
	// 审计历史里有这条编辑
	const rows = project.database
		.prepare('SELECT kind, origin FROM history WHERE work_id = ?')
		.all(ref.workId)
	expect(rows).toHaveLength(1)
	expect(String(rows[0].kind)).toBe('bible-patch:character')
	expect(String(rows[0].origin)).toBe('creator')
})

test('bible.patch rejects a stale revision without writing', async () => {
	await expect(
		patchBibleEntry(project, {
			...input,
			category: 'characters',
			entryId: 'traveler',
			expectedRevision: 'not-the-current-revision',
			changes: { personality: 'x' },
		}),
	).rejects.toMatchObject({ code: 'stale_revision' })
	const after = await readBible(project)
	expect(
		after.character.find((entry) => entry.id === 'traveler')?.personality,
	).toBeUndefined()
})

test('bible.patch validates field names and nested targets', async () => {
	const before = await readBible(project)
	const revision = bibleRevision(before)
	await expect(
		patchBibleEntry(project, {
			...input,
			category: 'characters',
			entryId: 'traveler',
			expectedRevision: revision,
			changes: { name: '改名不被允许' },
		}),
	).rejects.toMatchObject({ code: 'validation' })
	await expect(
		patchBibleEntry(project, {
			...input,
			category: 'characters',
			entryId: 'traveler',
			expectedRevision: revision,
			changes: { 'costumes.missing': '新描述' },
		}),
	).rejects.toMatchObject({ code: 'validation' })
})

test('bible.patch edits nested appearance and glossary note fields', async () => {
	// 种子里的 door 只有候选版本；补一条已确认术语用来覆盖已确认内容的编辑。
	const existing = await project.read(projectFiles.glossary(scope))
	await project.write(projectFiles.glossary(scope), {
		formatVersion: existing.formatVersion,
		entries: [
			...existing.entries,
			{
				id: 'lamp',
				status: 'confirmed',
				original: '灯',
				written: '灯',
				category: '物品',
			},
		],
	})
	const before = await readBible(project)
	let revision = bibleRevision(before)
	const first = await patchBibleEntry(project, {
		...input,
		category: 'characters',
		entryId: 'traveler',
		expectedRevision: revision,
		changes: { 'appearance.description': '黑发，戴旧围巾' },
	})
	revision = first.revision
	await patchBibleEntry(project, {
		...input,
		category: 'glossary',
		entryId: 'lamp',
		expectedRevision: revision,
		changes: { note: '只有主角这样叫' },
	})
	const after = await readBible(project)
	const traveler = after.character.find(
		(entry) => entry.id === 'traveler' && entry.status === 'confirmed',
	)
	expect(traveler?.appearance?.description).toBe('黑发，戴旧围巾')
	expect(after.glossary.find((entry) => entry.id === 'lamp')?.note).toBe(
		'只有主角这样叫',
	)
})

test('bible.patch edits a clean candidate and implicitly confirms it', async () => {
	// D2: 候选可直接编辑；编辑成功即隐式确认，之后按卷综合不再覆盖它。
	const revision = bibleRevision(await readBible(project))
	const result = await patchBibleEntry(project, {
		...input,
		category: 'glossary',
		entryId: 'door',
		expectedRevision: revision,
		changes: { note: '只有主角这样叫' },
	})
	expect(result.revision).not.toBe(revision)
	const after = await readBible(project)
	const door = after.glossary.find((entry) => entry.id === 'door')
	expect(door).toMatchObject({ note: '只有主角这样叫', status: 'confirmed' })
	// 审计历史里有这条编辑
	const rows = project.database
		.prepare('SELECT kind, origin FROM history WHERE work_id = ?')
		.all(ref.workId)
	expect(rows).toHaveLength(1)
	expect(String(rows[0].kind)).toBe('bible-patch:glossary')
})

test('bible.patch on a candidate with an unresolved conflict is rejected', async () => {
	// D2 的边界：有未决冲突提议落在上面的候选不能直接编辑——处置冲突
	// （接受/拒绝提议）会整条改写或删掉它，此刻的编辑要么被覆盖、要么
	// 抢跑在裁决前面。这里给只有候选版本的术语 door 发布一条冲突提议。
	// 直接编辑被拒绝。
	const bible = await readBible(project)
	const result: VolumeSynthesis = {
		formatVersion,
		volumeId: ref.volumeId,
		overview: 'conflict fixture',
		chapters: [],
		biblePatch: [],
		glossaryPatch: [],
		conflicts: [],
		glossaryConflicts: [
			{ ...bible.glossary[0], written: '铁门', conflict: '术语写法冲突' },
		],
		bibleRevision: bibleRevision(bible),
		bibleBase: bibleEntryBases(bible),
		baseVersion: 1,
	}
	await project.write(synthesisFiles(ref.volumeId).result, result)
	// 桥接冲突提议进库
	await getBible(project, input)
	const revision = bibleRevision(await readBible(project))
	await expect(
		patchBibleEntry(project, {
			...input,
			category: 'glossary',
			entryId: 'door',
			expectedRevision: revision,
			changes: { note: 'x' },
		}),
	).rejects.toMatchObject({ code: 'validation' })
})

test('bible.patch rejects a volumeId that does not contain the work', async () => {
	// volumeId 不是装饰：写进历史与事件的卷号必须真实存在且属于这部作品。
	const revision = bibleRevision(await readBible(project))
	await expect(
		patchBibleEntry(project, {
			...input,
			volumeId: 'no-such-volume',
			category: 'characters',
			entryId: 'traveler',
			expectedRevision: revision,
			changes: { personality: 'x' },
		}),
	).rejects.toMatchObject({ code: 'not_found' })
})

test('keepStaleAsset returns stale assets to drawn with cascade scope and audit row', async () => {
	// 造过期素材：基准图 + 连带差分 + 无关素材
	project.database
		.prepare(
			"INSERT INTO asset (work_id, asset_key, kind, status) VALUES (?, ?, 'base', 'stale')",
		)
		.run(ref.workId, 'traveler/uniform/base')
	project.database
		.prepare(
			"INSERT INTO asset (work_id, asset_key, kind, base_key, status) VALUES (?, ?, 'variant', ?, 'stale')",
		)
		.run(ref.workId, 'traveler/uniform/happy', 'traveler/uniform/base')
	project.database
		.prepare(
			"INSERT INTO asset (work_id, asset_key, kind, status) VALUES (?, ?, 'base', 'stale')",
		)
		.run(ref.workId, 'other/uniform/base')

	const assetOnly = await keepStaleAsset(project, {
		workId: ref.workId,
		assetId: 'traveler/uniform/base',
		scope: 'asset',
	})
	expect(assetOnly.assetIds).toEqual(['traveler/uniform/base'])
	expect(
		project.database
			.prepare('SELECT status FROM asset WHERE work_id = ? AND asset_key = ?')
			.get(ref.workId, 'traveler/uniform/happy'),
	).toMatchObject({ status: 'stale' })

	// 重新标过期后走连带范围
	project.database
		.prepare(
			"UPDATE asset SET status = 'stale' WHERE work_id = ? AND asset_key = ?",
		)
		.run(ref.workId, 'traveler/uniform/base')
	const cascade = await keepStaleAsset(project, {
		workId: ref.workId,
		assetId: 'traveler/uniform/base',
		scope: 'cascade',
	})
	expect(cascade.assetIds).toEqual([
		'traveler/uniform/base',
		'traveler/uniform/happy',
	])
	// 无关素材不受影响
	expect(
		project.database
			.prepare('SELECT status FROM asset WHERE work_id = ? AND asset_key = ?')
			.get(ref.workId, 'other/uniform/base'),
	).toMatchObject({ status: 'stale' })
	// 审计行
	const rows = project.database
		.prepare(
			"SELECT kind FROM history WHERE work_id = ? AND kind = 'keep-stale-asset'",
		)
		.all(ref.workId)
	expect(rows).toHaveLength(2)
})

test('keepStaleAsset cascade covers CGs whose depicts are fully kept', async () => {
	// 登记两张 CG：一张只描绘 traveler（被保留覆盖），另一张还描绘未保留的
	// other——后者必须继续过期，等它自己的处置。
	const registry = await project.read(projectFiles.assetRegistry(scope))
	await project.write(projectFiles.assetRegistry(scope), {
		formatVersion: registry.formatVersion,
		entries: [
			...registry.entries,
			{
				id: 'cg/reunion',
				type: 'cg',
				path: 'assets/cg/reunion.webp',
				status: 'drawn',
				depicts: { characters: ['traveler'] },
				aliases: [],
			},
			{
				id: 'cg/crowd',
				type: 'cg',
				path: 'assets/cg/crowd.webp',
				status: 'drawn',
				depicts: { characters: ['traveler', 'other'] },
				aliases: [],
			},
		],
	})
	// 过期素材：基准图 + 两张 CG
	project.database
		.prepare(
			"INSERT INTO asset (work_id, asset_key, kind, status) VALUES (?, ?, 'base', 'stale')",
		)
		.run(ref.workId, 'traveler/uniform/base')
	for (const cgId of ['cg/reunion', 'cg/crowd'])
		project.database
			.prepare(
				"INSERT INTO asset (work_id, asset_key, kind, status) VALUES (?, ?, 'cg', 'stale')",
			)
			.run(ref.workId, cgId)

	const cascade = await keepStaleAsset(project, {
		workId: ref.workId,
		assetId: 'traveler/uniform/base',
		scope: 'cascade',
	})
	// 只描绘 traveler 的 CG 被连带保留；还描绘 other 的继续过期。
	expect(cascade.assetIds).toEqual(['cg/reunion', 'traveler/uniform/base'])
	expect(
		project.database
			.prepare('SELECT status FROM asset WHERE work_id = ? AND asset_key = ?')
			.get(ref.workId, 'cg/crowd'),
	).toMatchObject({ status: 'stale' })
})

test('keepStaleAsset rejects assets that are not stale with contract error codes', async () => {
	project.database
		.prepare(
			"INSERT INTO asset (work_id, asset_key, kind, status) VALUES (?, ?, 'base', 'drawn')",
		)
		.run(ref.workId, 'traveler/uniform/base')
	let thrown: unknown
	try {
		await keepStaleAsset(project, {
			workId: ref.workId,
			assetId: 'traveler/uniform/base',
			scope: 'asset',
		})
	} catch (error) {
		thrown = error
	}
	// 非过期素材必须报 validation（契约内错误码，穿过 IPC 边界不降级为 internal）
	expect(thrown).toMatchObject({ code: 'validation' })
	try {
		await keepStaleAsset(project, {
			workId: ref.workId,
			assetId: 'missing/uniform/base',
			scope: 'asset',
		})
	} catch (error) {
		thrown = error
	}
	expect(thrown).toMatchObject({ code: 'not_found' })
})

test('getBible reports the home volume as defaultVolumeId', async () => {
	const view = await getBible(project, input)
	expect(view.defaultVolumeId).toBe(ref.volumeId)
})

test('bible.patch covers timeline and relations entries beyond characters/locations', async () => {
	// 时间线与关系文件在种子里不存在：先写一条，再走同一套白名单编辑
	const scope = { level: 'series' } as const
	await project.write(projectFiles.timeline(scope), {
		formatVersion: 1,
		entries: [
			{
				id: 'ev1',
				event: '旅人抵达城门',
				storyTime: '第一天',
				chapterId: ref.chapterId,
				status: 'confirmed',
			},
		],
	})
	await project.write(projectFiles.relations(scope), {
		formatVersion: 1,
		entries: [
			{
				id: 'rel1',
				from: 'traveler',
				to: 'traveler',
				description: '自言自语的旧习',
				status: 'confirmed',
			},
		],
	})
	let revision = bibleRevision(await readBible(project))
	const first = await patchBibleEntry(project, {
		...input,
		category: 'timeline',
		entryId: 'ev1',
		expectedRevision: revision,
		changes: { event: '旅人在城门前驻足', storyTime: '第一天傍晚' },
	})
	revision = first.revision
	await patchBibleEntry(project, {
		...input,
		category: 'relations',
		entryId: 'rel1',
		expectedRevision: revision,
		changes: { description: '旅人对影子的执念' },
	})
	const after = await readBible(project)
	expect(after.timeline.find((entry) => entry.id === 'ev1')).toMatchObject({
		event: '旅人在城门前驻足',
		storyTime: '第一天傍晚',
	})
	expect(after.relation.find((entry) => entry.id === 'rel1')?.description).toBe(
		'旅人对影子的执念',
	)
})

test('bible.patch edits figure tags and keyColors with enum validation', async () => {
	const before = await readBible(project)
	let revision = bibleRevision(before)
	// 写入 figure.gender / figure.age；keyColors 需要外貌描述与三键齐全
	// （schema 硬约束），一次编辑里带齐。
	const first = await patchBibleEntry(project, {
		...input,
		category: 'characters',
		entryId: 'traveler',
		expectedRevision: revision,
		changes: {
			'figure.gender': 'female',
			'figure.age': 'adult',
			'appearance.description': '银发少女',
			'appearance.keyColors.hair': '银白',
			'appearance.keyColors.eyes': '紫',
			'appearance.keyColors.clothing': '白',
		},
	})
	revision = first.revision
	let traveler = (await readBible(project)).character.find(
		(entry) => entry.id === 'traveler' && entry.status === 'confirmed',
	)
	expect(traveler?.figure).toEqual({ gender: 'female', age: 'adult' })
	expect(traveler?.appearance?.keyColors?.hair).toBe('银白')
	// 枚举之外的值：typed validation，不写库。
	await expect(
		patchBibleEntry(project, {
			...input,
			category: 'characters',
			entryId: 'traveler',
			expectedRevision: revision,
			changes: { 'figure.gender': 'unknown-gender' },
		}),
	).rejects.toMatchObject({ code: 'validation' })
	await expect(
		patchBibleEntry(project, {
			...input,
			category: 'characters',
			entryId: 'traveler',
			expectedRevision: revision,
			changes: { 'figure.age': 'ancient' },
		}),
	).rejects.toMatchObject({ code: 'validation' })
	// 清空两个标签：figure 整体剪掉（空对象与缺省同义，反向 diff 不留噪音）。
	const cleared = await patchBibleEntry(project, {
		...input,
		category: 'characters',
		entryId: 'traveler',
		expectedRevision: revision,
		changes: { 'figure.gender': '', 'figure.age': '' },
	})
	revision = cleared.revision
	traveler = (await readBible(project)).character.find(
		(entry) => entry.id === 'traveler' && entry.status === 'confirmed',
	)
	expect(traveler?.figure).toBeUndefined()
	// keyColors 不允许清空（schema 要求三键齐全）。
	await expect(
		patchBibleEntry(project, {
			...input,
			category: 'characters',
			entryId: 'traveler',
			expectedRevision: revision,
			changes: { 'appearance.keyColors.hair': '' },
		}),
	).rejects.toMatchObject({ code: 'validation' })
	// 审计历史保留旧值（反向 diff 的数据源）：第一次编辑的 previous 没有
	// figure，next 带着写入的标签——前后都是完整条目 JSON。
	const rows = project.database
		.prepare(
			"SELECT previous, next FROM history WHERE work_id = ? AND kind = 'bible-patch:character' ORDER BY rowid",
		)
		.all(ref.workId) as { previous: string; next: string }[]
	// recordHistory 的 previous/next 是完整条目内容的持久化文本（具体编码
	// 与编辑器历史共用同一约定）——反向 diff 所需的旧值/新值都在里面：
	// 第一次编辑的 next 带写入的标签，previous 没有 figure。
	const writeWithFigure = rows.find(
		(row) => row.next.includes('female') && row.next.includes('adult'),
	)
	expect(writeWithFigure).toBeDefined()
	expect(writeWithFigure?.previous.includes('female')).toBe(false)
	const clearWrite = rows.find((row) => row.next.includes('keyColors'))
	expect(clearWrite).toBeDefined()
})

test('bible.patch writes and clears the style supplement field', async () => {
	// 本作补充（visual-direction 任务 08 修复轮）是 styles 条目的结构化
	// 字段——直接编辑写 supplement，不再拼进 description；空串清除。
	await project.write(projectFiles.style(scope), {
		formatVersion,
		entries: [
			{
				id: 'main',
				status: 'confirmed',
				description: '柔和赛璐璐插画',
			},
		],
	})
	const before = await readBible(project)
	const result = await patchBibleEntry(project, {
		...input,
		category: 'styles',
		entryId: 'main',
		expectedRevision: bibleRevision(before),
		changes: { supplement: '本作的眼睛要画得更圆' },
	})
	expect(result.revision).not.toBe(bibleRevision(before))
	let after = await readBible(project)
	let style = after.style.find((entry) => entry.id === 'main')
	expect(style?.supplement).toBe('本作的眼睛要画得更圆')
	// 描述不受补充编辑影响——拼接失真（修复前的前缀拼合）不存在了。
	expect(style?.description).toBe('柔和赛璐璐插画')
	// 空字符串清除字段（patchable 顶层可选字段的通用语义）。
	await patchBibleEntry(project, {
		...input,
		category: 'styles',
		entryId: 'main',
		expectedRevision: result.revision,
		changes: { supplement: '' },
	})
	after = await readBible(project)
	style = after.style.find((entry) => entry.id === 'main')
	expect(style && 'supplement' in style ? style.supplement : undefined).toBe(
		undefined,
	)
})
