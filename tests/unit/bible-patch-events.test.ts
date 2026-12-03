import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, test } from 'vitest'
import {
	bibleRevision,
	getBible,
} from '../../packages/creator/src/bible/editing'
import type { CreatorFrame } from '../../packages/creator/src/contract'
import { Project } from '../../packages/creator/src/project'
import { createCreatorRuntime } from '../../packages/creator/src/runtime'
import { readBible } from '../../packages/creator/src/synthesis/patch'
import { ref, seed } from '../fixtures/project-schema/seed'
import { createTestCipher } from '../fixtures/test-cipher'

let dataDir: string
beforeEach(async () => {
	dataDir = await mkdtemp(join(tmpdir(), 'novelive-bible-events-'))
})
afterEach(async () => {
	await rm(dataDir, { recursive: true, force: true })
})

async function seedWork() {
	const projectDir = join(dataDir, 'project')
	await seed(projectDir)
	await mkdir(join(dataDir, 'projects'), { recursive: true })
	await writeFile(join(dataDir, 'projects', ref.workId), projectDir)
	return projectDir
}

function openRuntime(sink: (frame: CreatorFrame) => void) {
	return createCreatorRuntime({
		dataDir,
		generation: 1,
		cipher: createTestCipher(),
		keychainAvailable: true,
		onEvent: sink,
	})
}

test('bible.patch publishes a schema-valid bible.changed event and audits the write', async () => {
	const projectDir = await seedWork()
	const frames: CreatorFrame[] = []
	const runtime = openRuntime((frame) => frames.push(frame))
	try {
		using project = await Project.open(projectDir)
		const revision = bibleRevision(await readBible(project))
		const result = await runtime.registry.run(
			'bible.patch',
			{
				workId: ref.workId,
				volumeId: ref.volumeId,
				category: 'characters',
				entryId: 'traveler',
				expectedRevision: revision,
				changes: { personality: '沉稳' },
			},
			new AbortController().signal,
		)
		expect(result).toHaveProperty('revision')
		const events = frames.flatMap((frame) =>
			frame.type === 'event' ? [frame.envelope.event] : [],
		)
		const changed = events.find((event) => event.type === 'bible.changed')
		expect(changed).toBeDefined()
		if (changed?.type === 'bible.changed') {
			expect(changed.payload.workId).toBe(ref.workId)
			expect(changed.payload.reason).toBe('patch')
		}
		const after = await getBible(project, {
			workId: ref.workId,
			volumeId: ref.volumeId,
		})
		expect(
			after.characters.find(
				(entry) => entry.id === 'traveler' && entry.status === 'confirmed',
			)?.personality,
		).toBe('沉稳')
	} finally {
		await runtime.shutdown()
	}
})

test('production.keepStaleAsset publishes bible.changed with reason keep', async () => {
	const projectDir = await seedWork()
	{
		using project = await Project.open(projectDir)
		project.database
			.prepare(
				"INSERT INTO asset (work_id, asset_key, kind, status) VALUES (?, ?, 'base', 'stale')",
			)
			.run(ref.workId, 'traveler/uniform/base')
	}
	const frames: CreatorFrame[] = []
	const runtime = openRuntime((frame) => frames.push(frame))
	try {
		const result = await runtime.registry.run(
			'production.keepStaleAsset',
			{ workId: ref.workId, assetId: 'traveler/uniform/base', scope: 'asset' },
			new AbortController().signal,
		)
		expect(result).toEqual({ assetIds: ['traveler/uniform/base'] })
		const events = frames.flatMap((frame) =>
			frame.type === 'event' ? [frame.envelope.event] : [],
		)
		const changed = events.find((event) => event.type === 'bible.changed')
		if (changed?.type === 'bible.changed')
			expect(changed.payload.reason).toBe('keep')
		expect(changed).toBeDefined()
	} finally {
		await runtime.shutdown()
	}
})

test('bible.get output carries defaultVolumeId and passes contract validation', async () => {
	await seedWork()
	const runtime = openRuntime(() => {})
	try {
		const result = await runtime.registry.run(
			'bible.get',
			{ workId: ref.workId, volumeId: ref.volumeId },
			new AbortController().signal,
		)
		// registry.run 走发送端契约校验：形状非法时这里已经抛错。
		expect(result).toHaveProperty('defaultVolumeId', ref.volumeId)
	} finally {
		await runtime.shutdown()
	}
})

test('keepStaleAsset validation error keeps its code across the command boundary', async () => {
	const projectDir = await seedWork()
	{
		using project = await Project.open(projectDir)
		project.database
			.prepare(
				"INSERT INTO asset (work_id, asset_key, kind, status) VALUES (?, ?, 'base', 'drawn')",
			)
			.run(ref.workId, 'traveler/uniform/base')
	}
	const runtime = openRuntime(() => {})
	try {
		let thrown: unknown
		try {
			await runtime.registry.run(
				'production.keepStaleAsset',
				{
					workId: ref.workId,
					assetId: 'traveler/uniform/base',
					scope: 'asset',
				},
				new AbortController().signal,
			)
		} catch (error) {
			thrown = error
		}
		// creatorCommandError 只放行契约内错误码；validation 必须在码表中，
		// 否则创作者只收到无信息的 internal。
		expect(thrown).toMatchObject({ code: 'validation' })
	} finally {
		await runtime.shutdown()
	}
})
