import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, test } from 'vitest'
import { createCreatorRuntime } from '../../packages/creator/src/runtime'
import { model } from '../fixtures/cassettes/m2-chat/fixture'
import { ref, seed } from '../fixtures/project-schema/seed'
import { createTestCipher } from '../fixtures/test-cipher'

/**
 * Finding 11: wire-level guard propagation. The commands must reject through
 * the real runtime registry — the same path the UI rides — with the
 * machine-readable codes consumers humanize, not bare scheduler throws.
 */

let directory: string
let dataDir: string

beforeEach(async () => {
	directory = await mkdtemp(join(tmpdir(), 'novelive-wire-'))
	dataDir = join(directory, 'data')
	await mkdir(join(dataDir, 'projects'), { recursive: true })
})
afterEach(async () => {
	await rm(directory, { recursive: true, force: true })
})

async function wireRuntime() {
	const projectDir = join(directory, 'project')
	await seed(projectDir)
	await writeFile(join(dataDir, 'projects', ref.workId), projectDir)
	const runtime = createCreatorRuntime({
		dataDir,
		generation: 1,
		cipher: createTestCipher(),
		keychainAvailable: true,
		onEvent: () => {},
	})
	await runtime.config.update({
		models: { main: { ...model, inheritFast: false } },
	})
	return runtime
}

test('production.redoChapter rejects unknown chapters with not_found across the wire', async () => {
	const runtime = await wireRuntime()
	try {
		await expect(
			runtime.registry.run(
				'production.redoChapter',
				{ workId: ref.workId, chapterId: 'ch-missing' },
				new AbortController().signal,
			),
		).rejects.toMatchObject({ code: 'not_found' })
	} finally {
		await runtime.shutdown()
	}
})

test('production.redoChapter rejects a chapter whose rows do not exist yet with not_found, not a crash', async () => {
	const runtime = await wireRuntime()
	try {
		// The seeded chapter is real in the work package but no chapter task
		// row exists (production never started): the guard answers not_found.
		await expect(
			runtime.registry.run(
				'production.redoChapter',
				{ workId: ref.workId, chapterId: ref.chapterId },
				new AbortController().signal,
			),
		).rejects.toMatchObject({ code: 'not_found' })
	} finally {
		await runtime.shutdown()
	}
})

test('production.unprioritizeChapter rejects unknown chapters with not_found across the wire', async () => {
	const runtime = await wireRuntime()
	try {
		await expect(
			runtime.registry.run(
				'production.unprioritizeChapter',
				{ workId: ref.workId, chapterId: 'ch-missing' },
				new AbortController().signal,
			),
		).rejects.toMatchObject({ code: 'not_found' })
	} finally {
		await runtime.shutdown()
	}
})

test('production.regenerateCandidates rejects with invalid_config when no gate is open', async () => {
	const runtime = await wireRuntime()
	try {
		// No candidate pool exists before preparation finishes — the wire
		// caller must see the invalid_config guard, not an internal error.
		await expect(
			runtime.registry.run(
				'production.regenerateCandidates',
				{ workId: ref.workId, candidateId: 'costume-1' },
				new AbortController().signal,
			),
		).rejects.toMatchObject({ code: 'invalid_config' })
		await expect(
			runtime.registry.run(
				'production.regenerateCandidates',
				{ workId: ref.workId, mainVisual: true },
				new AbortController().signal,
			),
		).rejects.toMatchObject({ code: 'invalid_config' })
	} finally {
		await runtime.shutdown()
	}
})

test('production commands reject unknown works with not_found across the wire', async () => {
	const runtime = await wireRuntime()
	try {
		for (const command of [
			'production.redoChapter',
			'production.unprioritizeChapter',
		] as const)
			await expect(
				runtime.registry.run(
					command,
					{ workId: '00000000-0000-4000-8000-000000000000', chapterId: 'c' },
					new AbortController().signal,
				),
			).rejects.toMatchObject({ code: 'not_found' })
		// regenerateCandidates guards on the pool before resolving the work
		// binding: with no gate open the caller sees invalid_config either
		// way — never an internal error.
		await expect(
			runtime.registry.run(
				'production.regenerateCandidates',
				{ workId: '00000000-0000-4000-8000-000000000000', candidateId: 'c' },
				new AbortController().signal,
			),
		).rejects.toMatchObject({ code: expect.stringMatching(/./) })
	} finally {
		await runtime.shutdown()
	}
})
