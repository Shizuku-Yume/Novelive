import { rm } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { afterEach, beforeEach, expect, test } from 'vitest'
import { getBible } from '../../packages/creator/src/bible/editing'
import { keepStaleAsset } from '../../packages/creator/src/bible/staleness'
import { Project } from '../../packages/creator/src/project'
import { projectFiles } from '../../packages/format/src/model'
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

test('keepStaleAsset returns stale assets to drawn with cascade scope and a change card', async () => {
	// 造过期素材：基准图 + 连带差分 + 无关素材
	project.database
		.prepare(
			"INSERT INTO asset (work_id, asset_id, kind, scope_level, scope_id, file_path, status, revision, metadata_json, created_at, updated_at) VALUES (?, ?, 'character', 'series', 'series', 'assets/traveler/uniform/base.webp', 'stale', 1, '{}', 0, 0)",
		)
		.run(ref.workId, 'traveler/uniform/base')
	project.database
		.prepare(
			"INSERT INTO asset (work_id, asset_id, kind, scope_level, scope_id, base_asset_id, file_path, status, revision, metadata_json, created_at, updated_at) VALUES (?, ?, 'variant', 'series', 'series', ?, 'assets/traveler/uniform/happy.webp', 'stale', 1, '{}', 0, 0)",
		)
		.run(ref.workId, 'traveler/uniform/happy', 'traveler/uniform/base')
	project.database
		.prepare(
			"INSERT INTO asset (work_id, asset_id, kind, scope_level, scope_id, file_path, status, revision, metadata_json, created_at, updated_at) VALUES (?, ?, 'character', 'series', 'series', 'assets/other/uniform/base.webp', 'stale', 1, '{}', 0, 0)",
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
			.prepare('SELECT status FROM asset WHERE work_id = ? AND asset_id = ?')
			.get(ref.workId, 'traveler/uniform/happy'),
	).toMatchObject({ status: 'stale' })

	// 重新标过期后走连带范围
	project.database
		.prepare(
			"UPDATE asset SET status = 'stale' WHERE work_id = ? AND asset_id = ?",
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
			.prepare('SELECT status FROM asset WHERE work_id = ? AND asset_id = ?')
			.get(ref.workId, 'other/uniform/base'),
	).toMatchObject({ status: 'stale' })
	const cards = project.database
		.prepare(
			"SELECT kind FROM session_entry WHERE kind='card' AND json_extract(content_json,'$.card.title')='保留原图'",
		)
		.all()
	expect(cards).toHaveLength(2)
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
			"INSERT INTO asset (work_id, asset_id, kind, scope_level, scope_id, file_path, status, revision, metadata_json, created_at, updated_at) VALUES (?, ?, 'character', 'series', 'series', 'assets/traveler/uniform/base.webp', 'stale', 1, '{}', 0, 0)",
		)
		.run(ref.workId, 'traveler/uniform/base')
	for (const cgId of ['cg/reunion', 'cg/crowd'])
		project.database
			.prepare(
				"INSERT INTO asset (work_id, asset_id, kind, scope_level, scope_id, file_path, status, revision, metadata_json, created_at, updated_at) VALUES (?, ?, 'cg', 'series', 'series', ?, 'stale', 1, '{}', 0, 0)",
			)
			.run(ref.workId, cgId, `assets/${cgId}.webp`)

	const cascade = await keepStaleAsset(project, {
		workId: ref.workId,
		assetId: 'traveler/uniform/base',
		scope: 'cascade',
	})
	// 只描绘 traveler 的 CG 被连带保留；还描绘 other 的继续过期。
	expect(cascade.assetIds).toEqual(['cg/reunion', 'traveler/uniform/base'])
	expect(
		project.database
			.prepare('SELECT status FROM asset WHERE work_id = ? AND asset_id = ?')
			.get(ref.workId, 'cg/crowd'),
	).toMatchObject({ status: 'stale' })
})

test('keepStaleAsset rejects assets that are not stale with contract error codes', async () => {
	project.database
		.prepare(
			"INSERT INTO asset (work_id, asset_id, kind, scope_level, scope_id, file_path, status, revision, metadata_json, created_at, updated_at) VALUES (?, ?, 'character', 'series', 'series', 'assets/traveler/uniform/base.webp', 'drawn', 1, '{}', 0, 0)",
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
