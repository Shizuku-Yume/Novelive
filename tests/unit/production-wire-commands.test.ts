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

test('production.redrawCandidates rejects with a typed guard when the workbench has no matching candidates', async () => {
	const runtime = await wireRuntime()
	try {
		// redrawCandidates is the workbench successor of regenerateCandidates
		// (task 06). Before any preparation the style card is not final, so
		// prepareRedraw's first guard rejects deterministically with
		// visual_style_not_final (the card-existence invalid_config check comes
		// after the style gate) — the wire caller must see that typed code,
		// never an internal error. The input schema itself is also validated:
		// a missing note fails schema rejection before reaching the session.
		const input = {
			workId: ref.workId,
			cardId: 'emilia',
			costumeId: 'default',
			baseVersion: 1,
			baseCandidateIndex: 1,
			note: '换一种发型',
			count: 2,
		}
		await expect(
			runtime.registry.run(
				'production.redrawCandidates',
				input,
				new AbortController().signal,
			),
		).rejects.toMatchObject({ code: 'visual_style_not_final' })
	} finally {
		await runtime.shutdown()
	}
})

test('production.finalizeCard rejects unknown cards with a typed guard across the wire', async () => {
	const runtime = await wireRuntime()
	try {
		await expect(
			runtime.registry.run(
				'production.finalizeCard',
				{ workId: ref.workId, cardId: 'no-such-card' },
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
		// redrawCandidates is validated before the work binding resolves in
		// either direction; an unknown work must surface a typed rejection —
		// never an internal error.
		await expect(
			runtime.registry.run(
				'production.redrawCandidates',
				{
					workId: '00000000-0000-4000-8000-000000000000',
					cardId: 'c',
					costumeId: 'default',
					baseVersion: 1,
					baseCandidateIndex: 1,
					note: '重画',
					count: 1,
				},
				new AbortController().signal,
			),
		).rejects.toMatchObject({ code: expect.stringMatching(/./) })
	} finally {
		await runtime.shutdown()
	}
})
