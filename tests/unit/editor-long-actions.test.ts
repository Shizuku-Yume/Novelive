import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { projectFiles } from '@novelive/format/model'
import { parseScript } from '@novelive/format/script'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import { validatedEvent } from '../../packages/creator/src/contract'
import { actionProgressEvent } from '../../packages/creator/src/contract/events'
import { CreativeRevisions } from '../../packages/creator/src/editor/revisions'
import { picture } from '../fixtures/cassettes/m1b-art/fixture'
import {
	assetId,
	directory as cassettes,
	chapterId,
	revisionProject,
	rewritten,
	sceneId,
} from '../fixtures/cassettes/m2-revisions/fixture'

let directory: string

beforeEach(async () => {
	vi.stubEnv('NL_REPLAY', 'strict')
	directory = await mkdtemp(join(tmpdir(), 'novelive-long-actions-'))
})
afterEach(async () => {
	vi.unstubAllEnvs()
	await rm(directory, { recursive: true, force: true })
})

function rewriteWorker() {
	return {
		rewriteScene: async () => parseScript(rewritten).scenes[0],
		redraw: vi.fn(),
		adoptImage: vi.fn(),
		redo: vi.fn(),
	}
}

test('cancelling a rewrite aborts the in-flight run and creates no pending result', async () => {
	const run = await revisionProject(directory, {
		directory: cassettes,
		mode: 'strict',
	})
	try {
		// The worker observes the abort signal: a rewrite cancelled mid-flight
		// must surface as the signal's abort, never as a finished proposal.
		let observedAbort = false
		const entered = Promise.withResolvers<void>()
		const revisions = new CreativeRevisions(
			run.project,
			run.workId,
			run.editor,
			{
				rewriteScene: async (_chapter, _scene, signal) => {
					// The run waits inside the writer until the caller aborts; only
					// the abort can release it, so a resolution proves the signal
					// threaded through. An already-aborted signal (cancel fired
					// before the worker started) releases immediately.
					const gate = Promise.withResolvers<void>()
					if (signal.aborted) {
						observedAbort = true
						gate.resolve()
					} else {
						signal.addEventListener(
							'abort',
							() => {
								observedAbort = true
								gate.resolve()
							},
							{ once: true },
						)
					}
					entered.resolve()
					await gate.promise
					signal.throwIfAborted()
					return parseScript(rewritten).scenes[0]
				},
				redraw: vi.fn(),
				adoptImage: vi.fn(),
				redo: vi.fn(),
			},
		)
		const controller = new AbortController()
		const opened = await run.editor.open({ workId: run.workId, chapterId })
		const pending = revisions.rewriteScene(
			{
				workId: run.workId,
				chapterId,
				sceneId,
				expectedRevision: opened.chapter.revision,
				instruction: 'test',
			},
			controller.signal,
		)
		// Abort once the writer is genuinely in flight: the abort reaches the
		// waiting run and rejects it rather than letting a proposal finish.
		await entered.promise
		controller.abort()
		await expect(pending).rejects.toBeDefined()
		expect(observedAbort).toBe(true)
		// A cancelled run leaves no pending result and no rewrite file behind:
		// the creator asked for nothing, so nothing is owed to them.
		const { results } = await revisions.pendingResults({
			workId: run.workId,
			chapterId,
		})
		expect(results).toEqual([])
	} finally {
		run.project.close()
	}
})

test('a finished rewrite survives re-attach: pending lists it, apply works, discard cleans files', async () => {
	const run = await revisionProject(directory, {
		directory: cassettes,
		mode: 'strict',
	})
	try {
		const revisions = new CreativeRevisions(
			run.project,
			run.workId,
			run.editor,
			rewriteWorker(),
		)
		const opened = await run.editor.open({ workId: run.workId, chapterId })
		const proposal = await revisions.rewriteScene({
			workId: run.workId,
			chapterId,
			sceneId,
			expectedRevision: opened.chapter.revision,
			instruction: 'test',
		})
		// The creator navigates away without deciding: the result is pending.
		const listed = await revisions.pendingResults({
			workId: run.workId,
			chapterId,
		})
		expect(listed.results).toHaveLength(1)
		const row = listed.results[0]
		if (row.kind !== 'rewrite') throw new Error('expected a rewrite pending')
		expect(row.proposal.proposalId).toBe(proposal.proposalId)
		expect(row.hunks).toBe(proposal.hunks.length)
		expect(row.sceneId).toBe(sceneId)

		// Re-open (a fresh revisions instance, as after navigation) and apply
		// through the pending row: the proposal file is still there.
		const reattached = new CreativeRevisions(
			run.project,
			run.workId,
			run.editor,
			rewriteWorker(),
		)
		const applied = await reattached.applyRewrite({
			workId: run.workId,
			chapterId,
			sceneId,
			proposalId: row.proposal.proposalId,
			expectedRevision: row.proposal.expectedRevision,
			hunkIds: [row.proposal.hunks[0].id],
		})
		expect(applied.scenes[0].nvs).toContain('慢慢')
		// Applied means handled: the pending row is gone.
		expect(
			(await reattached.pendingResults({ workId: run.workId, chapterId }))
				.results,
		).toEqual([])

		// A second rewrite discarded instead: files and row are both cleaned.
		const again = await reattached.rewriteScene({
			workId: run.workId,
			chapterId,
			sceneId,
			expectedRevision: applied.revision,
			instruction: 'test',
		})
		const relisted = await reattached.pendingResults({
			workId: run.workId,
			chapterId,
		})
		const pendingRow = relisted.results[0]
		if (pendingRow?.kind !== 'rewrite') throw new Error('expected pending')
		const rewritePath = `source/production/rewrites/${again.proposalId}.json`
		expect(await run.project.readFile(rewritePath)).toBeDefined()
		const { discarded } = await reattached.discardPending({
			workId: run.workId,
			pendingId: pendingRow.pendingId,
		})
		expect(discarded).toBe(true)
		await expect(run.project.readFile(rewritePath)).rejects.toThrow()
		expect(
			(await reattached.pendingResults({ workId: run.workId, chapterId }))
				.results,
		).toEqual([])
	} finally {
		run.project.close()
	}
})

test('rewrite progress streams as valid action.progress events with real turn/token counts', async () => {
	const run = await revisionProject(directory, {
		directory: cassettes,
		mode: 'strict',
	})
	try {
		const updates: {
			actionId: string
			kind: string
			turns: number
			tokens: number
			startedAt: string
		}[] = []
		const revisions = new CreativeRevisions(
			run.project,
			run.workId,
			run.editor,
			{
				rewriteScene: async (_chapter, _scene, _signal, events) => {
					events?.({
						kind: 'request',
						turn: 1,
						input: 120,
						output: 40,
					} as never)
					events?.({
						kind: 'request',
						turn: 2,
						input: 130,
						output: 50,
					} as never)
					return parseScript(rewritten).scenes[0]
				},
				redraw: vi.fn(),
				adoptImage: vi.fn(),
				redo: vi.fn(),
			},
			{
				progress: (update) => updates.push({ ...update }),
			},
		)
		const opened = await run.editor.open({ workId: run.workId, chapterId })
		await revisions.rewriteScene(
			{
				workId: run.workId,
				chapterId,
				sceneId,
				expectedRevision: opened.chapter.revision,
				instruction: 'test',
			},
			new AbortController().signal,
		)
		// First emit is the start (0/0); each request event adds real counts.
		expect(updates.length).toBeGreaterThanOrEqual(3)
		expect(updates[0]).toMatchObject({ kind: 'rewrite', turns: 0, tokens: 0 })
		const last = updates.at(-1)
		expect(last).toMatchObject({ kind: 'rewrite', turns: 2, tokens: 340 })
		expect(Number.isNaN(Date.parse(last?.startedAt ?? ''))).toBe(false)
		// Every emitted envelope must pass the contract validation boundary.
		for (const update of updates)
			expect(() =>
				validatedEvent({
					type: 'action.progress',
					payload: { workId: run.workId, ...update },
				}),
			).not.toThrow()
		expect(
			actionProgressEvent.check({
				type: 'action.progress',
				payload: {
					workId: run.workId,
					actionId: updates[0].actionId,
					kind: 'regenerate',
					turns: 0,
					tokens: 0,
					startedAt: updates[0].startedAt,
				},
			}),
		).toBe(true)
		expect(
			actionProgressEvent.check({
				type: 'action.progress',
				payload: { workId: run.workId, actionId: 'x', kind: 'bogus' },
			}),
		).toBe(false)
	} finally {
		run.project.close()
	}
})

test('regenerateImage count semantics: 1 replaces directly, N persists a pending candidate set', async () => {
	const run = await revisionProject(directory, {
		directory: cassettes,
		mode: 'strict',
	})
	try {
		const png = await picture(64, 96, true)
		const revisions = new CreativeRevisions(
			run.project,
			run.workId,
			run.editor,
			{
				rewriteScene: async () => parseScript(rewritten).scenes[0],
				redraw: async (_asset, target) => {
					await run.project.writeFile(target.path, png)
					return { status: 'drawn' }
				},
				adoptImage: async (_asset, source, commit) => {
					const files = new Map<string, Uint8Array>()
					files.set(run.path, await run.project.readFile(source))
					await commit(files)
					return run.path
				},
				redo: vi.fn(),
			},
		)
		// count 1: the single candidate is installed immediately, nothing pending.
		const single = await revisions.regenerateImage({
			workId: run.workId,
			assetId,
			expectedRevision: await revisions.imageRevision(assetId),
			count: 1,
		})
		expect(single.status).toBe('applied')
		expect(
			(await revisions.pendingResults({ workId: run.workId })).results,
		).toEqual([])

		// count 3: a candidate set persists as pending; picking consumes it.
		const multi = await revisions.regenerateImage({
			workId: run.workId,
			assetId,
			expectedRevision: await revisions.imageRevision(assetId),
			count: 3,
		})
		if (multi.status !== 'candidates') throw new Error('expected candidates')
		expect(multi.candidates).toHaveLength(3)
		expect(multi.pendingId).toBeDefined()
		const listed = await revisions.pendingResults({ workId: run.workId })
		expect(listed.results).toHaveLength(1)
		const row = listed.results[0]
		if (row.kind !== 'candidates')
			throw new Error('expected candidates pending')
		expect(row.candidates).toHaveLength(3)

		// Discarding the set removes every candidate file.
		for (const candidate of row.candidates)
			expect(await run.project.readFile(candidate.cachePath)).toBeDefined()
		await revisions.discardPending({
			workId: run.workId,
			pendingId: row.pendingId,
		})
		for (const candidate of row.candidates)
			await expect(run.project.readFile(candidate.cachePath)).rejects.toThrow()
		expect(
			(await revisions.pendingResults({ workId: run.workId })).results,
		).toEqual([])
	} finally {
		run.project.close()
	}
})

test('stage-direction hunks round trip: directive changes diff and apply onto the beat', async () => {
	const run = await revisionProject(directory, {
		directory: cassettes,
		mode: 'strict',
	})
	try {
		// The rewrite keeps every text line but swaps the @show directive:
		// the diff must carry it as a directiveBeat hunk, and apply must put
		// the new directive above the surviving line.
		const rewrittenDirectives = [
			'scene 纸船',
			'source p0001-p0001',
			'',
			'@show ada/uniform/neutral left',
			': 暮色中，一只纸船从桥下漂过。',
			'@hide center',
			': 桥下很安静。',
			'',
		].join('\n')
		const revisions = new CreativeRevisions(
			run.project,
			run.workId,
			run.editor,
			{
				rewriteScene: async () => parseScript(rewrittenDirectives).scenes[0],
				redraw: vi.fn(),
				adoptImage: vi.fn(),
				redo: vi.fn(),
			},
		)
		const opened = await run.editor.open({ workId: run.workId, chapterId })
		const proposal = await revisions.rewriteScene({
			workId: run.workId,
			chapterId,
			sceneId,
			expectedRevision: opened.chapter.revision,
			instruction: 'test',
		})
		const directiveHunks = proposal.hunks.filter(
			(hunk) => hunk.directiveBeat !== undefined,
		)
		expect(directiveHunks.length).toBeGreaterThanOrEqual(1)
		const first = directiveHunks[0]
		expect(first.before).toContain('@show ada/uniform/neutral center')
		expect(first.after).toContain('@show ada/uniform/neutral left')
		const applied = await revisions.applyRewrite({
			workId: run.workId,
			chapterId,
			sceneId,
			proposalId: proposal.proposalId,
			expectedRevision: proposal.expectedRevision,
			hunkIds: proposal.hunks.map((hunk) => hunk.id),
		})
		const nvs = applied.scenes[0].nvs
		expect(nvs).toContain('@show ada/uniform/neutral left')
		expect(nvs).not.toContain('@show ada/uniform/neutral center')
		// The directive sits above its beat's surviving text line.
		const lines = nvs.split('\n')
		const showIndex = lines.findIndex((line) =>
			line.includes('@show ada/uniform/neutral left'),
		)
		expect(lines[showIndex + 1]).toContain(': 暮色中，一只纸船从桥下漂过。')
		// Applying the same hunk set again reports the consumed proposal.
		await expect(
			revisions.applyRewrite({
				workId: run.workId,
				chapterId,
				sceneId,
				proposalId: proposal.proposalId,
				expectedRevision: proposal.expectedRevision,
				hunkIds: proposal.hunks.map((hunk) => hunk.id),
			}),
		).rejects.toMatchObject({ code: 'not_found' })
	} finally {
		run.project.close()
	}
})

test('scene-start insertion prepends before the first beat directive block', async () => {
	const run = await revisionProject(directory, {
		directory: cassettes,
		mode: 'strict',
	})
	try {
		// The rewrite adds a directive + text line at the very start of the
		// scene: the hunk is a pure addition with afterLineId null. Apply must
		// splice it ahead of the first beat's @show directive — between the
		// directive and its text line would corrupt playback order.
		const prepended = [
			'scene 纸船',
			'source p0001-p0001',
			'',
			'@shake',
			': 新的一句开头。',
			'@show ada/uniform/neutral center',
			': 暮色中，一只纸船从桥下漂过。',
			': 桥下很安静。',
			'',
		].join('\n')
		const revisions = new CreativeRevisions(
			run.project,
			run.workId,
			run.editor,
			{
				rewriteScene: async () => parseScript(prepended).scenes[0],
				redraw: vi.fn(),
				adoptImage: vi.fn(),
				redo: vi.fn(),
			},
		)
		const opened = await run.editor.open({ workId: run.workId, chapterId })
		const proposal = await revisions.rewriteScene({
			workId: run.workId,
			chapterId,
			sceneId,
			expectedRevision: opened.chapter.revision,
			instruction: 'test',
		})
		const insertion = proposal.hunks.find(
			(hunk) => hunk.afterLineId === null && hunk.before.length === 0,
		)
		expect(insertion).toBeDefined()
		const applied = await revisions.applyRewrite({
			workId: run.workId,
			chapterId,
			sceneId,
			proposalId: proposal.proposalId,
			expectedRevision: proposal.expectedRevision,
			hunkIds: proposal.hunks.map((hunk) => hunk.id),
		})
		const lines = applied.scenes[0].nvs.split('\n')
		const shake = lines.findIndex((line) => line.trim() === '@shake')
		const opening = lines.findIndex((line) => line.includes('新的一句开头'))
		const show = lines.findIndex((line) =>
			line.includes('@show ada/uniform/neutral center'),
		)
		const first = lines.findIndex((line) =>
			line.includes(': 暮色中，一只纸船从桥下漂过。'),
		)
		expect(shake).toBeGreaterThanOrEqual(0)
		// The new beat (directive then its line) precedes the original first
		// beat's directive, which itself still sits directly above its line.
		expect(shake).toBeLessThan(show)
		expect(opening).toBe(shake + 1)
		expect(first).toBe(show + 1)
	} finally {
		run.project.close()
	}
})

test('invalid directive lines in rewrite hunks are rejected on apply', async () => {
	const run = await revisionProject(directory, {
		directory: cassettes,
		mode: 'strict',
	})
	try {
		const revisions = new CreativeRevisions(
			run.project,
			run.workId,
			run.editor,
			rewriteWorker(),
		)
		const opened = await run.editor.open({ workId: run.workId, chapterId })
		const proposal = await revisions.rewriteScene({
			workId: run.workId,
			chapterId,
			sceneId,
			expectedRevision: opened.chapter.revision,
			instruction: 'test',
		})
		// Corrupt the stored rewrite file: an unknown @-command must not apply.
		const rewritePath = `source/production/rewrites/${proposal.proposalId}.json`
		const stored = JSON.parse(
			(await run.project.readFile(rewritePath)).toString(),
		)
		stored.proposal.hunks[0].after = [
			'@nosuchcommand foo bar',
			...stored.proposal.hunks[0].after,
		]
		await run.project.writeFile(rewritePath, JSON.stringify(stored))
		await expect(
			revisions.applyRewrite({
				workId: run.workId,
				chapterId,
				sceneId,
				proposalId: proposal.proposalId,
				expectedRevision: proposal.expectedRevision,
				hunkIds: [proposal.hunks[0].id],
			}),
		).rejects.toMatchObject({ code: 'invalid_config' })
		// The scene file is untouched by the rejected apply.
		const sceneText = await run.project.readFile(
			projectFiles.scene(run.ref, sceneId),
		)
		expect(sceneText.toString()).toContain(
			': 暮色中，一只纸船从桥下漂过。 #0001',
		)
	} finally {
		run.project.close()
	}
})
