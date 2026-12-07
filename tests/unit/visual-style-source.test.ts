import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { formatVersion, projectFiles } from '@novelive/format/model'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { createConfigStore } from '../../packages/creator/src/config'
import { Project } from '../../packages/creator/src/project'
import { createProduction } from '../../packages/creator/src/project/production'
import { configuration } from '../fixtures/cassettes/m1b-gate/fixture'
import { ref, seed } from '../fixtures/project-schema/seed'
import { createTestCipher } from '../fixtures/test-cipher'

/**
 * 快照 `visual.style` 的画风来源解析（refreshVisualInfo）：库来源条目把
 * 画风库 id 翻译成 styleId + sourceLabel（库条目 name，绝不透裸 id）；
 * 库条目被删/读不出时 styleMissing 替代 sourceLabel。测试打开真实会话
 * （production.get → refreshVisualInfo），不需要跑准备——视觉活动由一条
 * 持久 visual_card 行证明。
 */

let directory: string
let dataDir: string
let projectDir: string

beforeEach(async () => {
	directory = await mkdtemp(join(tmpdir(), 'novelive-visual-style-'))
	dataDir = join(directory, 'data')
	projectDir = join(directory, 'project')
	await seed(projectDir)
})
afterEach(async () => {
	await rm(directory, { recursive: true, force: true })
})

async function writeLibraryStyle(styleId: string, name: string) {
	const dir = join(dataDir, 'styles', styleId)
	await mkdir(dir, { recursive: true })
	// StyleRecord 的最小合法形状（style-library/types.ts styleRecordSchema）。
	await writeFile(
		join(dir, 'style.json'),
		JSON.stringify({
			id: styleId,
			name,
			userDescription: '',
			generatedDescription: '',
			status: 'ready',
			referenceMode: 'samples',
			version: 2,
			steps: {
				classify: { state: 'done' },
				describe: { state: 'done' },
				samples: { state: 'done' },
			},
			references: [],
			trials: [],
		}),
	)
}

async function seedWorkbenchState() {
	using project = await Project.open(projectDir)
	project.database
		.prepare(
			`INSERT OR IGNORE INTO work (work_id, title, queue_pos, status, created_at)
			 VALUES (?, '测试作品', 1, 'active', 1)`,
		)
		.run(ref.workId)
	project.database
		.prepare(
			`INSERT INTO visual_card (work_id, card_id, kind, status, first_chapter, updated_at)
			 VALUES (?, 'style', 'style', 'final', 0, 1)`,
		)
		.run(ref.workId)
	await project.write(projectFiles.style({ level: 'series' }), {
		formatVersion,
		entries: [
			{
				id: 'style',
				status: 'confirmed',
				description: '库画风。',
				source: { kind: 'library', styleId: 'lib-style-1', version: 2 },
			},
		],
	})
}

async function openSession() {
	const config = createConfigStore(dataDir, createTestCipher(), true)
	await config.update(configuration)
	const production = createProduction(
		dataDir,
		config,
		{
			fetch: async () => {
				throw new Error('Session open must not call providers')
			},
		},
		() => {},
		() => {},
	)
	await production.remember(ref.workId, projectDir)
	return production
}

describe('visual style source resolution', () => {
	it('reports the library style display name and id when the record exists', async () => {
		await writeLibraryStyle('lib-style-1', '柚子社画风')
		await seedWorkbenchState()
		const production = await openSession()
		try {
			const session = await production.get(ref.workId)
			expect(session.snapshot().visual?.style).toMatchObject({
				sourceKind: 'library',
				styleId: 'lib-style-1',
				sourceLabel: '柚子社画风',
			})
			expect(session.snapshot().visual?.style.styleMissing).toBeUndefined()
		} finally {
			await production.close()
		}
	})

	it('marks styleMissing and omits sourceLabel when the library record is gone', async () => {
		await seedWorkbenchState()
		const production = await openSession()
		try {
			const session = await production.get(ref.workId)
			const style = session.snapshot().visual?.style
			expect(style).toMatchObject({
				sourceKind: 'library',
				styleId: 'lib-style-1',
				styleMissing: true,
			})
			expect(style?.sourceLabel).toBeUndefined()
		} finally {
			await production.close()
		}
	})
})
