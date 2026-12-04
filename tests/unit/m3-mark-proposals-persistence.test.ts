import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { compile } from '@earendil-works/pi-schema'
import { projectFiles } from '@novelive/format/model'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import { createConfigStore } from '../../packages/creator/src/config'
import { commands } from '../../packages/creator/src/contract'
import { importTxtProject } from '../../packages/creator/src/import/wizard'
import { Project } from '../../packages/creator/src/project'
import { formatBinding } from '../../packages/creator/src/project/binding'
import {
	chapterWorker,
	productionModels,
} from '../../packages/creator/src/project/production-worker'
import { createCreatorRuntime } from '../../packages/creator/src/runtime'
import { configuration } from '../fixtures/cassettes/m1b-gate/fixture'
import { kernelSse } from '../fixtures/kernel-sse'
import { createTestCipher } from '../fixtures/test-cipher'
import { writerFlow } from '../fixtures/writer-flow'

let directory: string
beforeEach(async () => {
	vi.stubEnv('NL_REPLAY', '')
	directory = await mkdtemp(join(tmpdir(), 'novelive-mark-proposals-'))
})
afterEach(async () => {
	vi.unstubAllEnvs()
	await rm(directory, { recursive: true, force: true })
})

const original = ['第一章 纸船', '暮色中，一只纸船从桥下漂过。', ''].join('\n')

const nvs = 'scene 纸船\nsource p0001-p0001\n\n: 暮色中，一只纸船从桥下漂过。'
const proposedMarks = [
	{ name: 'dusk-glow', css: 'color: #aabbff;', perChar: true },
	{ name: 'boat-trail', css: 'opacity: 0.8;', perChar: false },
]

/**
 * M1b/M5 gate regression: a production write commit carrying writer-proposed
 * marks must land rows in `proposal`, and `editor.open` must both surface
 * them in `markSuggestions` and pass its output contract. The editor
 * session opens the project through the runtime's binding file — whose
 * second line carries the work title — pinning the whole read path a real
 * editor open takes.
 * (The gate failure opened the binding's two-line content as one path and
 * died on ENOENT with the `internal` alert before any banner could render.)
 */
test('write commit with proposedMarks persists proposals and editor.open returns them through the runtime', async () => {
	const sourcePath = join(directory, 'paper.txt')
	await writeFile(sourcePath, original)
	const imported = await importTxtProject({
		sourcePath,
		folder: directory,
		title: '纸船与灯火',
		encoding: 'utf-8',
		references: [],
	})
	if (imported.status !== 'ready') throw new Error('Fixture import failed')
	const { workId, projectDir } = imported

	const flow = writerFlow({
		scenes: [{ title: '纸船', from: 'p0001', to: 'p0001', nvs }],
		onSceneTurn: ({ toolResults }) =>
			toolResults === 0
				? undefined
				: kernelSse('submit_scene', { nvs, proposedMarks }),
	})

	const dataDir = join(directory, 'user-data')
	const config = createConfigStore(dataDir, createTestCipher(), true)
	await config.update(configuration)
	const models = await productionModels(config)

	// Drive the write step the way the production worker runs it: the commit
	// lands the draft and the mark proposals atomically through commitChapter.
	{
		using project = await Project.open(projectDir)
		const work = await project.read(projectFiles.work('v0001', workId))
		const chapterId = work.chapterIds[0]
		project.tasks.registerWork({ workId, title: work.title })
		const worker = chapterWorker(project, 'v0001', work, models, {
			fetch: flow,
		})
		await worker.worker.write({
			workId,
			chapterId,
			link: 'none',
			signal: new AbortController().signal,
		})
	}

	// The write commit persisted the proposals as pending rows keyed to the
	// chapter — the rows the gate found empty.
	{
		using project = await Project.open(projectDir)
		const rows = project.database
			.prepare(
				"SELECT prompt, payload, status FROM proposal WHERE kind = 'custom-mark' ORDER BY rowid",
			)
			.all() as { prompt: string; payload: string; status: string }[]
		expect(rows).toHaveLength(2)
		expect(rows.map(({ prompt }) => prompt)).toEqual([
			'dusk-glow',
			'boat-trail',
		])
		expect(rows.every(({ status }) => status === 'pending')).toBe(true)
		expect(
			rows.every(({ payload }) => JSON.parse(payload).chapterId === 'ch0001'),
		).toBe(true)
	}

	// Bind the work the way production remember() does: directory plus the
	// title second line. The runtime's editor session must read only the
	// directory line.
	const { mkdir, writeFile: write } = await import('node:fs/promises')
	await mkdir(join(dataDir, 'projects'), { recursive: true })
	await write(
		join(dataDir, 'projects', workId),
		formatBinding(projectDir, '纸船与灯火'),
	)

	const runtime = createCreatorRuntime({
		dataDir,
		generation: 1,
		cipher: createTestCipher(),
		keychainAvailable: false,
	})
	try {
		const result = (await runtime.registry.run(
			'editor.open',
			{ workId, chapterId: 'ch0001' },
			new AbortController().signal,
		)) as {
			chapter: { markSuggestions: unknown[] }
		}
		// registry.run validates the output against the editor.open contract
		// and throws `internal` on violation; reaching this line means the
		// output passed. The assertions below pin the content.
		expect(result.chapter.markSuggestions).toEqual([
			{
				id: expect.any(String),
				name: 'dusk-glow',
				css: 'color: #aabbff;',
				perChar: true,
			},
			{
				id: expect.any(String),
				name: 'boat-trail',
				css: 'opacity: 0.8;',
				perChar: false,
			},
		])
		// Explicit contract validation documents the gate's `internal` alert
		// failure mode: output failing validation never reaches the banners.
		const output = compile(commands['editor.open'].output)
		expect(output.check(result)).toBe(true)
	} finally {
		await runtime.shutdown()
	}
}, 60_000)
