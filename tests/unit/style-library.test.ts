import { createHash } from 'node:crypto'
import { access, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import { creatorCommandError } from '../../packages/creator/src/app/command-errors'
import { createConfigStore } from '../../packages/creator/src/config'
import type { EventEnvelope } from '../../packages/creator/src/contract'
import { createRegistry } from '../../packages/creator/src/registry'
import { runClassify } from '../../packages/creator/src/style-library/analysis/classify'
import { runDescribe } from '../../packages/creator/src/style-library/analysis/describe'
import {
	type RunnerDeps,
	resumeAnalysis,
	startAnalysis,
	stopAnalysis,
} from '../../packages/creator/src/style-library/analysis/runner'
import { runSamples } from '../../packages/creator/src/style-library/analysis/samples'
import { pickStyleReferences } from '../../packages/creator/src/style-library/analysis/steps'
import { registerStyleLibraryCommands } from '../../packages/creator/src/style-library/commands'
import { deriveStyleStatus } from '../../packages/creator/src/style-library/status'
import {
	createStyleLibraryStore,
	exportStyleForWork,
	type StyleLibraryStore,
} from '../../packages/creator/src/style-library/store'
import {
	type StepContext,
	type StyleRecord,
	type StyleReferenceRecord,
	type StyleStepName,
	stepFailureDetails,
	stepFailureSummary,
	type UsageRecorder,
} from '../../packages/creator/src/style-library/types'
import {
	connection,
	imageModel,
	type RenderCall,
	referenceKeys,
	renderFor,
	runnerReferenceKeys,
	strictImageFetch,
} from '../fixtures/cassettes/style-library/fixture'
import {
	referencePng,
	sampleWebp,
} from '../fixtures/cassettes/style-library/images'
import { visionFor } from '../fixtures/cassettes/style-library/provider'
import { kernelSse } from '../fixtures/kernel-sse'
import { createTestCipher } from '../fixtures/test-cipher'

/**
 * 分析三步与 composeTrialPrompt 走合成录制（tests/fixtures/cassettes/style-library，
 * NL_REPLAY=strict 回放，任何脱漏请求都会 fail closed）。
 */

let directory: string
let stylesDir: string
let store: StyleLibraryStore

beforeEach(async () => {
	vi.stubEnv('NL_REPLAY', '')
	directory = await mkdtemp(join(tmpdir(), 'novelive-style-library-'))
	stylesDir = join(directory, 'styles')
	store = createStyleLibraryStore(stylesDir)
})
afterEach(async () => {
	vi.unstubAllEnvs()
	vi.unstubAllGlobals()
	await rm(directory, { recursive: true, force: true })
})

async function uploadReferences(
	styleId: string,
	keys: readonly string[],
): Promise<StyleRecord> {
	let style = await store.get(styleId)
	for (const key of keys) {
		style = await store.addReference(styleId, {
			fileName: `${key}.png`,
			bytes: new Uint8Array(await referencePng(key, { mono: key === 'ink' })),
		})
	}
	return style
}

test('create initializes status, three steps and version', async () => {
	const style = await store.create({ name: '柚子社', userDescription: '鲜艳' })
	expect(style.status).toBe('analyzing')
	expect(style.version).toBe(0)
	expect(style.referenceMode).toBe('samples')
	expect(Object.keys(style.steps).sort()).toEqual([
		'classify',
		'describe',
		'samples',
	])
	for (const step of Object.values(style.steps))
		expect(step.state).toBe('pending')
	expect(style.references).toEqual([])
	expect(style.trials).toEqual([])
})

test('legacy style.json drops steps.trial and legacy trials, deletes v*-*.webp, and keeps samples', async () => {
	const created = await store.create({ name: 'legacy-style' })
	const styleDir = join(stylesDir, created.id)
	await writeFile(join(styleDir, 'trials', 'v1-male.webp'), Buffer.from('m1'))
	await writeFile(join(styleDir, 'trials', 'v1-female.webp'), Buffer.from('f1'))
	await writeFile(join(styleDir, 'trials', 'v2-male.webp'), Buffer.from('m2'))
	await writeFile(join(styleDir, 'samples', 's1.webp'), Buffer.from('sample'))

	const legacyJson = {
		id: created.id,
		name: 'legacy-style',
		userDescription: '旧用户描述',
		generatedDescription: '线条：细线\n不要什么：不要厚涂',
		status: 'review',
		referenceMode: 'samples',
		version: 0,
		steps: {
			classify: { state: 'done' },
			describe: { state: 'done' },
			samples: { state: 'done' },
			trial: { state: 'done' },
		},
		references: [
			{
				id: 'orig1',
				file: 'originals/orig1.png',
				assetType: 'sprite',
				tags: { gender: 'female', age: 'teen' },
				color: 'color',
				origin: 'original',
				classificationEdited: false,
				classified: true,
			},
			{
				id: 's1',
				file: 'samples/s1.webp',
				assetType: 'sprite',
				tags: { gender: 'female' },
				color: 'color',
				origin: 'sample',
				classificationEdited: false,
				slot: 'sprite-female-dark',
				sampleStatus: 'confirmed',
			},
		],
		trials: [
			{
				version: 1,
				male: 'trials/v1-male.webp',
				female: 'trials/v1-female.webp',
				at: 1700000000000,
			},
		],
	}
	await writeFile(
		join(styleDir, 'style.json'),
		`${JSON.stringify(legacyJson, null, 2)}\n`,
	)

	const loaded = await store.get(created.id)
	expect(Object.keys(loaded.steps).sort()).toEqual([
		'classify',
		'describe',
		'samples',
	])
	expect('trial' in loaded.steps).toBe(false)
	expect(loaded.trials).toEqual([])
	expect(loaded.status).toBe('review')
	const sample = loaded.references.find((r) => r.id === 's1')
	expect(sample).toBeDefined()
	expect(sample?.sampleStatus).toBe('confirmed')
	expect(sample?.sampleSource).toBeUndefined()

	// Legacy trial webp files must be removed from disk.
	await expect(
		access(join(styleDir, 'trials', 'v1-male.webp')),
	).rejects.toMatchObject({ code: 'ENOENT' })
	await expect(
		access(join(styleDir, 'trials', 'v1-female.webp')),
	).rejects.toMatchObject({ code: 'ENOENT' })
	await expect(
		access(join(styleDir, 'trials', 'v2-male.webp')),
	).rejects.toMatchObject({ code: 'ENOENT' })
	// Existing sample file remains intact.
	await expect(
		access(join(styleDir, 'samples', 's1.webp')),
	).resolves.toBeUndefined()
})

test('mono images never become style references in the work export', async () => {
	const style = await store.create({ name: 'mono-test' })
	await uploadReferences(style.id, ['heroine', 'ink'])
	const inkId = (await store.get(style.id)).references[1].id
	await store.update(style.id, (draft) => {
		for (const reference of draft.references) {
			if (reference.id === inkId) reference.color = 'mono'
		}
	})
	for (const mode of ['samples', 'originals'] as const) {
		await store.update(style.id, (draft) => {
			draft.referenceMode = mode
		})
		const exported = exportStyleForWork(await store.get(style.id), stylesDir)
		expect(
			exported.references.every((reference) => reference.color === 'color'),
		).toBe(true)
		expect(
			exported.references.some((reference) => reference.referenceId === inkId),
		).toBe(false)
	}
})

test('export picks confirmed samples in samples mode and originals in originals mode', async () => {
	const style = await store.create({ name: 'export-test' })
	await uploadReferences(style.id, ['heroine'])
	await store.update(style.id, (draft) => {
		draft.references.push(
			{
				id: 'sample-confirmed',
				file: 'samples/sample-confirmed.webp',
				assetType: 'sprite',
				tags: { gender: 'female', age: 'teen' },
				color: 'color',
				origin: 'sample',
				classificationEdited: false,
				sampleStatus: 'confirmed',
				sampleSource: 'original',
			},
			{
				id: 'sample-pending',
				file: 'samples/sample-pending.webp',
				assetType: 'sprite',
				color: 'color',
				origin: 'sample',
				classificationEdited: false,
				sampleStatus: 'pending',
			},
		)
		draft.version = 2
		draft.generatedDescription = '画法：生成段\n不要：不要灰暗。'
	})
	const samplesMode = exportStyleForWork(await store.get(style.id), stylesDir)
	expect(samplesMode.referenceMode).toBe('samples')
	expect(samplesMode.version).toBe(2)
	expect(
		samplesMode.references.map((reference) => reference.referenceId),
	).toEqual(['sample-confirmed'])

	await store.update(style.id, (draft) => {
		draft.referenceMode = 'originals'
	})
	const originalsMode = exportStyleForWork(await store.get(style.id), stylesDir)
	expect(originalsMode.references.length).toBe(1)
	expect(originalsMode.references[0].origin).toBe('original')
})

test('export description merges user and generated text with the user first', async () => {
	const style = await store.create({
		name: 'desc-test',
		userDescription: '用户要求鲜艳',
	})
	await store.update(style.id, (draft) => {
		draft.generatedDescription = '画法：细线平涂\n不要：不要模糊。'
	})
	const exported = exportStyleForWork(await store.get(style.id), stylesDir)
	expect(exported.description).toBe(
		'用户要求鲜艳\n画法：细线平涂\n不要：不要模糊。',
	)
})

test('updateReference-style edits pin classificationEdited in the store', async () => {
	const style = await store.create({ name: 'edit-test' })
	await uploadReferences(style.id, ['heroine'])
	const target = (await store.get(style.id)).references[0]
	await store.update(style.id, (draft) => {
		const reference = draft.references.find((entry) => entry.id === target.id)
		if (!reference) throw new Error('missing reference')
		reference.assetType = 'cg'
		reference.tags = { gender: 'male' }
		reference.classificationEdited = true
	})
	const edited = await store.get(style.id)
	expect(edited.references[0].assetType).toBe('cg')
	expect(edited.references[0].tags).toEqual({ gender: 'male' })
	expect(edited.references[0].classificationEdited).toBe(true)
})

test('running steps settle back to pending when read from disk', async () => {
	const style = await store.create({ name: 'crash-test' })
	await store.update(style.id, (draft) => {
		draft.steps.classify = { state: 'running' }
	})
	const reopened = await store.get(style.id)
	expect(reopened.steps.classify.state).toBe('pending')
})

test('concurrent updates serialize without torn writes', async () => {
	const style = await store.create({ name: 'race-test' })
	await Promise.all(
		Array.from({ length: 8 }, (_, index) =>
			store.update(style.id, (draft) => {
				draft.userDescription = `edit-${index}`
			}),
		),
	)
	const current = await store.get(style.id)
	expect(current.userDescription).toMatch(/^edit-\d$/)
})

// --- pickStyleReferences ---------------------------------------------------

function styleRef(
	id: string,
	overrides: Partial<StyleReferenceRecord> = {},
): StyleReferenceRecord {
	return {
		id,
		file: `originals/${id}.png`,
		assetType: 'sprite',
		color: 'color',
		origin: 'original',
		classificationEdited: false,
		...overrides,
	}
}

test('pickStyleReferences ranks gender > age > untagged > conflicting and excludes mono/sample', () => {
	const agedPool = [
		styleRef('male-teen', { tags: { gender: 'male', age: 'teen' } }),
		styleRef('untagged'),
		styleRef('female-adult', { tags: { gender: 'female', age: 'adult' } }),
		styleRef('female-teen', { tags: { gender: 'female', age: 'teen' } }),
		styleRef('mono-female', {
			color: 'mono',
			tags: { gender: 'female', age: 'teen' },
		}),
		styleRef('sample-female', {
			origin: 'sample',
			tags: { gender: 'female', age: 'teen' },
		}),
		styleRef('scene-ref', { assetType: 'scene' }),
	]
	expect(
		pickStyleReferences(agedPool, 'sprite', {
			gender: 'female',
			age: 'teen',
		}).map((reference) => reference.id),
	).toEqual(['female-teen', 'female-adult', 'untagged', 'male-teen'])
})

// --- Cassette-backed analysis steps (strict replay; network forbidden) ------

function strictReplayEnv() {
	vi.stubEnv('NL_REPLAY', 'strict')
	vi.stubEnv('NL_CASSETTE_DIR', 'tests/fixtures/cassettes/style-library')
	vi.stubGlobal('fetch', async () => {
		throw new Error('Network forbidden in strict replay test')
	})
}

function stepContext(
	styleId: string,
	scenario: string,
	overrides: Partial<StepContext> = {},
): StepContext {
	return {
		styleId,
		store,
		signal: new AbortController().signal,
		vision: visionFor(scenario),
		render: undefined,
		progress: () => {},
		recordUsage: { text() {}, image() {} },
		...overrides,
	}
}

test('classify persists cleanSprite, figures (locator/gender/age) and consistent main-character tags', async () => {
	strictReplayEnv()
	const style = await store.create({ name: 'classify-v2-test' })
	await uploadReferences(style.id, runnerReferenceKeys)
	await runClassify(stepContext(style.id, 'runner-full'))
	const current = await store.get(style.id)
	expect(current.steps.classify.state).toBe('done')

	const [heroine, hero, rival, ink, classroom, _park, festival, rooftop] =
		current.references
	// Clean sprites: cleanSprite=true, empty figures, tags from single character.
	expect(heroine.assetType).toBe('sprite')
	expect(heroine.cleanSprite).toBe(true)
	expect(heroine.figures).toBeUndefined()
	expect(heroine.tags).toEqual({ gender: 'female', age: 'teen' })
	expect(hero.cleanSprite).toBe(true)
	expect(hero.tags).toEqual({ gender: 'male', age: 'teen' })

	// Non-clean sprite: cleanSprite=false, figures persisted, tags match main figure.
	expect(rival.cleanSprite).toBe(false)
	expect(rival.figures).toEqual([
		{ locator: 'the character', gender: 'female', age: 'adult' },
	])
	expect(rival.tags).toEqual({ gender: 'female', age: 'adult' })

	// Mono sprite: color=mono, still classified.
	expect(ink.color).toBe('mono')

	// Scene: no characters.
	expect(classroom.assetType).toBe('scene')
	expect(classroom.cleanSprite).toBe(false)
	expect(classroom.figures).toBeUndefined()
	expect(classroom.tags).toBeUndefined()

	// Multi-character CG: <=3 figures with English locator, tags match main character (characters[0]).
	expect(festival.assetType).toBe('cg')
	expect(festival.cleanSprite).toBe(false)
	expect(festival.figures).toHaveLength(2)
	expect(festival.figures?.[0].locator).toMatch(/[a-zA-Z]/)
	expect(festival.tags).toEqual({
		gender: festival.figures?.[0].gender,
		age: festival.figures?.[0].age,
	})
	expect(rooftop.figures).toEqual([
		{ locator: 'the character', gender: 'male', age: 'teen' },
	])
	for (const reference of current.references)
		expect(reference.classified).toBe(true)
})

test('describe writes two-field wire format and retries on banned or effect words', async () => {
	strictReplayEnv()
	const style = await store.create({ name: 'describe-banned' })
	await uploadReferences(style.id, referenceKeys)
	await runClassify(stepContext(style.id, 'failing'))
	await runDescribe(stepContext(style.id, 'failing'))
	const current = await store.get(style.id)
	expect(current.steps.describe.state).toBe('done')
	expect(current.generatedDescription).toMatch(
		/^画法：[^\n]+\n不要：[^。\n]+。$/,
	)
	expect(current.generatedDescription).not.toContain('柔和')

	// Effect words (光点/微尘) in painting also trigger retry.
	const effectStyle = await store.create({ name: 'describe-effect' })
	await uploadReferences(effectStyle.id, referenceKeys)
	await runClassify(stepContext(effectStyle.id, 'failing-effect'))
	await runDescribe(stepContext(effectStyle.id, 'failing-effect'))
	const effectResult = await store.get(effectStyle.id)
	expect(effectResult.steps.describe.state).toBe('done')
	expect(effectResult.generatedDescription).not.toContain('光点')
	expect(effectResult.generatedDescription).not.toContain('微尘')
})

test('user-edited classification is never overwritten when classify reruns', async () => {
	strictReplayEnv()
	const style = await store.create({ name: 'edited-test' })
	await uploadReferences(style.id, referenceKeys)
	await runClassify(stepContext(style.id, 'edited'))
	const heroineId = (await store.get(style.id)).references[0].id
	await store.update(style.id, (draft) => {
		const reference = draft.references.find((entry) => entry.id === heroineId)
		if (!reference) throw new Error('missing reference')
		reference.assetType = 'cg'
		reference.tags = { gender: 'male' }
		reference.color = 'mono'
		reference.classificationEdited = true
	})
	await store.update(style.id, (draft) => {
		draft.steps.classify = { state: 'pending' }
		for (const reference of draft.references) delete reference.classified
	})
	await runClassify(stepContext(style.id, 'edited'))
	const current = await store.get(style.id)
	const edited = current.references.find((entry) => entry.id === heroineId)
	expect(edited?.assetType).toBe('cg')
	expect(edited?.tags).toEqual({ gender: 'male' })
	expect(edited?.color).toBe('mono')
	expect(edited?.classificationEdited).toBe(true)
	expect(current.steps.classify.state).toBe('done')
})

test('stopping classify mid-run keeps finished classifications; resume completes only the rest', async () => {
	strictReplayEnv()
	const style = await store.create({ name: 'resume-test' })
	await uploadReferences(style.id, referenceKeys)
	const controller = new AbortController()
	controller.abort()
	await expect(
		runClassify(stepContext(style.id, 'happy', { signal: controller.signal })),
	).rejects.toThrow()
	let current = await store.get(style.id)
	expect(current.steps.classify.state).not.toBe('done')
	await runClassify(stepContext(style.id, 'happy'))
	current = await store.get(style.id)
	expect(current.steps.classify.state).toBe('done')
})

// --- Runner & Samples v2 orchestration -------------------------------------

type ProgressEvent = {
	step: StyleStepName
	state: string
	detail?: string
	imagesDone?: number
	imagesTotal?: number
}

function sha256(bytes: Buffer | Uint8Array): string {
	return createHash('sha256').update(bytes).digest('hex')
}

async function referenceHash(key: string): Promise<string> {
	return sha256(await referencePng(key, { mono: key === 'ink' }))
}

function runnerHarness(
	options: {
		scenario?: string
		failOn?: readonly number[]
		holdAt?: number
		onHoldEntered?: () => void
		holdRelease?: Promise<void>
	} = {},
) {
	const events: EventEnvelope[] = []
	const progress: ProgressEvent[] = []
	const calls: RenderCall[] = []
	const usage = {
		text: [] as { model: string }[],
		image: [] as { model: string; imageCount: number }[],
	}
	const recordUsage: UsageRecorder = {
		text(model) {
			usage.text.push({ model })
		},
		image(model, imageCount) {
			usage.image.push({ model, imageCount })
		},
	}
	const deps: RunnerDeps = {
		store,
		vision: async () => visionFor(options.scenario ?? 'runner-full'),
		render: async (signal) => {
			const handle = renderFor({
				calls,
				fetch: strictImageFetch(),
				failOn: options.failOn,
				holdAt: options.holdAt,
				onHoldEntered: options.onHoldEntered,
				holdRelease: options.holdRelease,
				signal,
			})
			return async (prompt, refs, size, transparent) => {
				const result = await handle(prompt, refs, size, transparent)
				if ('bytes' in result) recordUsage.image(imageModel, 1)
				return result
			}
		},
		publish: (envelope) => {
			events.push(envelope)
			if (envelope.event.type === 'styleLibrary.progress') {
				progress.push(
					envelope.event.payload as unknown as ProgressEvent & {
						step: StyleStepName
					},
				)
			}
		},
		recordUsage,
	}
	return { deps, events, progress, calls, usage }
}

function transitions(progress: ProgressEvent[]): string[] {
	const order: string[] = []
	for (const event of progress) {
		const key = `${event.step}:${event.state}`
		if (order[order.length - 1] !== key) order.push(key)
	}
	return order
}

test('runner executes 3 steps, routes cleanSprite pass-through vs conversion vs fill-up, and enters review', async () => {
	strictReplayEnv()
	const style = await store.create({ name: 'runner-order' })
	await uploadReferences(style.id, runnerReferenceKeys)
	const harness = runnerHarness()
	await startAnalysis(harness.deps, style.id)

	const current = await store.get(style.id)
	for (const step of ['classify', 'describe', 'samples'] as const)
		expect(current.steps[step].state).toBe('done')
	expect(transitions(harness.progress)).toEqual([
		'classify:running',
		'classify:done',
		'describe:running',
		'describe:done',
		'samples:running',
		'samples:done',
	])

	expect(current.generatedDescription).toMatch(/^画法：.*\n不要：.*。$/)
	const samples = current.references.filter((r) => r.origin === 'sample')
	// 2 clean passthroughs (heroine, hero) + 4 converted sprites (rival, festival x2, rooftop)
	// + 2 converted scenes + 2 converted cgs + 1 male fill-up = 11 samples.
	expect(samples).toHaveLength(11)
	expect(samples.filter((s) => s.sampleSource === 'original')).toHaveLength(2)
	expect(samples.filter((s) => s.sampleSource === 'converted')).toHaveLength(8)
	expect(samples.filter((s) => s.sampleSource === 'fill')).toHaveLength(1)

	// Render calls: 8 conversions + 1 fill-up = 9 (pass-throughs make 0 render calls!).
	expect(harness.calls).toHaveLength(9)
	expect(harness.usage.image).toHaveLength(9)
	expect(harness.usage.text.length).toBeGreaterThan(0)
	expect(current.trials).toEqual([])
	expect(current.status).toBe('review')

	// Confirming samples + calling exportStyleForWork works without trials.
	await store.update(style.id, (draft) => {
		for (const reference of draft.references)
			if (reference.origin === 'sample') reference.sampleStatus = 'confirmed'
	})
	const exported = exportStyleForWork(await store.get(style.id), stylesDir)
	expect(exported.references).toHaveLength(11)
})

test('samples review-fail triggers one redraw with issues; second fail drops sample without failing step', async () => {
	strictReplayEnv()
	// 1) Fail once -> redraw with issues appended -> pass on attempt 2.
	const retryStyle = await store.create({ name: 'review-retry-pass' })
	await uploadReferences(retryStyle.id, ['rival'])
	const retryHarness = runnerHarness({ scenario: 'review-retry-pass' })
	await startAnalysis(retryHarness.deps, retryStyle.id)
	const afterRetry = await store.get(retryStyle.id)
	expect(afterRetry.steps.samples.state).toBe('done')
	const convertedAfterRetry = afterRetry.references.filter(
		(r) => r.origin === 'sample' && r.sampleSource === 'converted',
	)
	expect(convertedAfterRetry).toHaveLength(1)
	// First two render calls were rival attempt 1 and rival attempt 2 (with review issues).
	expect(retryHarness.calls[1].prompt).toContain('Fix these issues')
	expect(retryHarness.calls[1].prompt).toContain('椅子')

	// 2) Fail twice -> conversion sample dropped, progress mentions skip, step still succeeds.
	const dropStyle = await store.create({ name: 'review-fail-drop' })
	await uploadReferences(dropStyle.id, ['rival'])
	const dropHarness = runnerHarness({ scenario: 'review-fail-drop' })
	await startAnalysis(dropHarness.deps, dropStyle.id)
	const afterDrop = await store.get(dropStyle.id)
	expect(afterDrop.steps.samples.state).toBe('done')
	expect(
		afterDrop.references.filter(
			(r) => r.origin === 'sample' && r.sampleSource === 'converted',
		),
	).toHaveLength(0)
	expect(
		dropHarness.progress.some(
			(p) =>
				p.step === 'samples' &&
				p.detail?.includes('未通过审核') &&
				p.detail?.includes('发饰'),
		),
	).toBe(true)
})

test('female-only library designs 3 male fill-ups (plus missing female) with gender and age in prompts and reuses persisted designs on resume', async () => {
	strictReplayEnv()
	const style = await store.create({ name: 'female-only-fill' })
	await uploadReferences(style.id, ['heroine', 'rival'])
	const harness = runnerHarness({ scenario: 'female-only' })
	await startAnalysis(harness.deps, style.id)

	const current = await store.get(style.id)
	expect(current.steps.samples.state).toBe('done')
	const sprites = current.references.filter(
		(r) => r.origin === 'sample' && r.assetType === 'sprite',
	)
	expect(sprites.filter((s) => s.tags?.gender === 'female')).toHaveLength(3)
	expect(sprites.filter((s) => s.tags?.gender === 'male')).toHaveLength(3)
	const maleFills = sprites.filter(
		(s) => s.sampleSource === 'fill' && s.tags?.gender === 'male',
	)
	expect(maleFills).toHaveLength(3)
	expect(maleFills.map((s) => s.tags?.age)).toEqual(['teen', 'adult', 'child'])

	// Every fill-up render prompt states name + age + gender explicitly.
	const maleFillCalls = harness.calls.slice(-3)
	expect(maleFillCalls[0].prompt).toContain('少年男性')
	expect(maleFillCalls[1].prompt).toContain('成年男性')
	expect(maleFillCalls[2].prompt).toContain('儿童男性')

	// Fill designs are persisted on style.
	expect(current.fillDesigns).toHaveLength(4)

	// Simulate discarding all samples via confirmSamples and regenerating: persisted fillDesigns are reused.
	const { registry, signal } = await setupCommandRegistry()
	const discardIds = current.references
		.filter((r) => r.origin === 'sample')
		.map((r) => r.id)
	await registry.run(
		'styleLibrary.confirmSamples',
		{ styleId: style.id, keep: [], discard: discardIds },
		signal,
	)
	const rerunCalls: RenderCall[] = []
	await runSamples(
		stepContext(style.id, 'female-only', {
			render: renderFor({ calls: rerunCalls, fetch: strictImageFetch() }),
		}),
	)
	expect(rerunCalls).toHaveLength(5)
})

test('conversion caps limit converted sprites to 12 (round-robin), scenes to 4, and cgs to 4', async () => {
	const style = await store.create({ name: 'caps-test' })
	await store.update(style.id, (draft) => {
		draft.generatedDescription = '画法：赛璐璐平涂\n不要：不要灰调。'
		draft.steps.classify = { state: 'done' }
		draft.steps.describe = { state: 'done' }
	})
	const pngBytes = await referencePng('rival')
	// Upload 6 sprites (2 figures each -> 12 sprite conversions max), 5 scenes (4 max), 5 cgs (4 max).
	for (let i = 0; i < 6; i++) {
		await store.addReference(style.id, {
			fileName: `s${i}.png`,
			bytes: pngBytes,
		})
	}
	for (let i = 0; i < 5; i++) {
		await store.addReference(style.id, {
			fileName: `sc${i}.png`,
			bytes: pngBytes,
		})
	}
	for (let i = 0; i < 5; i++) {
		await store.addReference(style.id, {
			fileName: `cg${i}.png`,
			bytes: pngBytes,
		})
	}
	await store.update(style.id, (draft) => {
		draft.references.forEach((ref, i) => {
			ref.classified = true
			if (i < 6) {
				ref.assetType = 'sprite'
				ref.cleanSprite = false
				ref.figures = [
					{
						locator: `char ${i}-0`,
						gender: i % 2 === 0 ? 'female' : 'male',
						age: 'teen',
					},
					{
						locator: `char ${i}-1`,
						gender: i % 2 === 0 ? 'male' : 'female',
						age: 'adult',
					},
					{ locator: `char ${i}-2`, gender: 'female', age: 'child' },
				]
			} else if (i < 11) {
				ref.assetType = 'scene'
				ref.cleanSprite = false
			} else {
				ref.assetType = 'cg'
				ref.cleanSprite = false
				ref.figures = [
					{ locator: `cgchar ${i}`, gender: 'female', age: 'teen' },
				]
			}
		})
	})

	// Stub fetch to answer review pass + synthetic image without needing cassette rows.
	const renderedPrompts: string[] = []
	vi.stubGlobal(
		'fetch',
		async (input: RequestInfo | URL, init?: RequestInit) => {
			const request = new Request(input, init)
			const url = new URL(request.url)
			if (url.pathname.includes('/images/')) {
				const body = await request.json()
				renderedPrompts.push(String(body.prompt))
				const webp = await sampleWebp(`cap-${renderedPrompts.length}`)
				return Response.json({
					data: [{ b64_json: webp.toString('base64') }],
				})
			}
			const { kernelSse } = await import('../fixtures/kernel-sse')
			return kernelSse('submit_sample_review', { pass: true, issues: [] })
		},
	)

	const renderCalls: RenderCall[] = []
	const fakeRender = async (
		prompt: string,
		refs: readonly Buffer[],
		size: { width: number; height: number },
		transparent: boolean,
	) => {
		renderCalls.push({ prompt, refs: [...refs], size, transparent })
		renderedPrompts.push(prompt)
		return { bytes: await sampleWebp(`cap-${renderCalls.length}`) }
	}

	await runSamples(
		stepContext(style.id, 'happy', {
			render: fakeRender,
		}),
	)

	const final = await store.get(style.id)
	const converted = final.references.filter(
		(r) => r.sampleSource === 'converted',
	)
	const convertedSprites = converted.filter((r) => r.assetType === 'sprite')
	const convertedScenes = converted.filter((r) => r.assetType === 'scene')
	const convertedCgs = converted.filter((r) => r.assetType === 'cg')
	expect(convertedSprites).toHaveLength(12)
	expect(convertedScenes).toHaveLength(4)
	expect(convertedCgs).toHaveLength(4)
	// Round-robin: first 6 converted sprites must be each sprite's first character (`char 0-0` .. `char 5-0`),
	// plus first character of cg0..cg4 before second character of sprites!
	for (let i = 0; i < 6; i++) {
		expect(renderCalls[i].prompt).toContain(`char ${i}-0`)
	}
	expect(renderCalls[6].prompt).toContain('cgchar 11')
	expect(renderCalls[11].prompt).toContain('char 0-1')
})

test('runner stop mid-samples then resume replays only unfinished steps', async () => {
	strictReplayEnv()
	const style = await store.create({ name: 'runner-stop' })
	await uploadReferences(style.id, runnerReferenceKeys)
	const gate = Promise.withResolvers<void>()
	const gateEntered = Promise.withResolvers<void>()
	const harness = runnerHarness({
		holdAt: 1,
		onHoldEntered: () => gateEntered.resolve(),
		holdRelease: gate.promise,
	})

	const firstRun = startAnalysis(harness.deps, style.id)
	await gateEntered.promise
	stopAnalysis(style.id)
	gate.resolve()
	await firstRun

	let current = await store.get(style.id)
	expect(current.steps.classify.state).toBe('done')
	expect(current.steps.describe.state).toBe('done')
	expect(current.steps.samples.state).toBe('pending')
	// 2 clean pass-throughs + 1st completed conversion = 3 persisted samples.
	expect(
		current.references.filter((reference) => reference.origin === 'sample'),
	).toHaveLength(3)
	expect(harness.calls).toHaveLength(2)
	expect(harness.usage.image).toHaveLength(1)

	const progressAfterStop = harness.progress.length
	await resumeAnalysis(harness.deps, style.id)
	current = await store.get(style.id)
	expect(current.steps.samples.state).toBe('done')
	const resumed = harness.progress.slice(progressAfterStop)
	expect(
		resumed.some((e) => e.step === 'classify' && e.state === 'running'),
	).toBe(false)
	expect(
		resumed.some((e) => e.step === 'describe' && e.state === 'running'),
	).toBe(false)
	expect(
		current.references.filter((reference) => reference.origin === 'sample'),
	).toHaveLength(11)
	expect(harness.calls.length - 2).toBe(8)
})

test('runner stop after a completed render persists the paid image instead of discarding it', async () => {
	strictReplayEnv()
	const style = await store.create({ name: 'runner-stop-persist' })
	await uploadReferences(style.id, runnerReferenceKeys)
	const gate = Promise.withResolvers<void>()
	const gateEntered = Promise.withResolvers<void>()
	// 第 9 次渲染（index 8）是补画样本：无后续审核，完成后先落盘再响应中断。
	const harness = runnerHarness({
		holdAt: 8,
		onHoldEntered: () => gateEntered.resolve(),
		holdRelease: gate.promise,
	})

	const firstRun = startAnalysis(harness.deps, style.id)
	await gateEntered.promise
	gate.resolve()
	stopAnalysis(style.id)
	await firstRun

	let current = await store.get(style.id)
	expect(current.steps.samples.state).toBe('pending')
	// 2 张直用 + 8 张转换 + 1 张刚画完的补画 = 11 张样本全部落盘保留。
	expect(
		current.references.filter((reference) => reference.origin === 'sample'),
	).toHaveLength(11)
	expect(harness.usage.image).toHaveLength(9)

	await resumeAnalysis(harness.deps, style.id)
	current = await store.get(style.id)
	expect(current.steps.samples.state).toBe('done')
	expect(
		current.references.filter((reference) => reference.origin === 'sample'),
	).toHaveLength(11)
	expect(harness.calls).toHaveLength(9)
})
test('runner samples pick user-edited classification and skip mono images', async () => {
	strictReplayEnv()
	const style = await store.create({ name: 'runner-picking' })
	await uploadReferences(style.id, runnerReferenceKeys)
	await store.update(style.id, (draft) => {
		const heroine = draft.references[0]
		heroine.assetType = 'cg'
		heroine.tags = { gender: 'female', age: 'adult' }
		heroine.color = 'mono'
		heroine.classificationEdited = true
	})
	const harness = runnerHarness({ scenario: 'runner-edited' })
	await startAnalysis(harness.deps, style.id)
	expect((await store.get(style.id)).steps.samples.state).toBe('done')

	const inkHash = await referenceHash('ink')
	const heroineHash = await referenceHash('heroine')
	for (const call of harness.calls) {
		const refHashes = call.refs.map((ref) => sha256(ref))
		expect(refHashes).not.toContain(inkHash)
		expect(refHashes).not.toContain(heroineHash)
	}
})

test('runner step failure marks needs_attention with structured details and no internal paths', async () => {
	strictReplayEnv()
	const style = await store.create({ name: 'runner-failure' })
	await uploadReferences(style.id, runnerReferenceKeys)
	const harness = runnerHarness({ failOn: [0] })
	await startAnalysis(harness.deps, style.id)

	const current = await store.get(style.id)
	expect(current.steps.classify.state).toBe('done')
	expect(current.steps.describe.state).toBe('done')
	expect(current.steps.samples.state).toBe('failed')
	expect(current.status).toBe('needs_attention')
	expect(current.steps.samples.error).toBeTruthy()
	expect(current.steps.samples.error).not.toContain('originals/')
	expect(current.steps.samples.details?.length).toBeGreaterThan(0)
	for (const detail of current.steps.samples.details ?? []) {
		expect(detail.unit).toMatch(/^样本·/)
		expect(detail.message).not.toContain('originals/')
	}
	expect(harness.usage.image).toHaveLength(0)
})

test('deriveStyleStatus: three steps done without confirmed samples is review', async () => {
	const style = await store.create({ name: 'derive-review' })
	await uploadReferences(style.id, ['heroine'])
	await store.update(style.id, (draft) => {
		for (const step of Object.values(draft.steps)) step.state = 'done'
		draft.references.push({
			id: 'sample-pending',
			file: 'samples/sample-pending.webp',
			assetType: 'sprite',
			color: 'color',
			origin: 'sample',
			classificationEdited: false,
			sampleStatus: 'pending',
		})
	})
	expect(deriveStyleStatus(await store.get(style.id))).toBe('review')
	await store.update(style.id, (draft) => {
		draft.steps.samples = { state: 'failed', error: 'x' }
	})
	expect(deriveStyleStatus(await store.get(style.id))).toBe('needs_attention')
	await store.update(style.id, (draft) => {
		draft.steps.samples = { state: 'pending' }
	})
	expect(deriveStyleStatus(await store.get(style.id))).toBe('analyzing')
})

test('runClassify failure error is a short Chinese summary with structured details', async () => {
	strictReplayEnv()
	const style = await store.create({ name: 'classify-failure' })
	await uploadReferences(style.id, referenceKeys)
	let thrown: unknown
	try {
		await runClassify(stepContext(style.id, 'missing-cassette-scenario'))
	} catch (error) {
		thrown = error
	}
	expect(thrown).toBeInstanceOf(Error)
	const message = (thrown as Error).message
	expect(message).toMatch(/^\d+ \/ \d+ 张参考图分类失败/)
	expect(message).not.toContain('originals/')
	const details = stepFailureDetails(thrown)
	expect(details?.length).toBe(referenceKeys.length)
})

test('stepFailureSummary surfaces plain-object contract error messages', () => {
	expect(
		stepFailureSummary({
			code: 'invalid_config',
			message: '图片模型没有配置，先在设置里填好图片模型的地址和模型名',
		}),
	).toBe('图片模型没有配置，先在设置里填好图片模型的地址和模型名')
	expect(stepFailureSummary(new Error('boom'))).toBe('boom')
})

// --- Commands: confirm, drawTrial, deleteTrial, composeTrialPrompt ---------

async function setupCommandRegistry() {
	const config = createConfigStore(directory, createTestCipher(), true)
	const events: EventEnvelope[] = []
	const registry = createRegistry()
	registerStyleLibraryCommands(registry, {
		dataDir: directory,
		config,
		publish: (envelope) => events.push(envelope),
		strictReplayOptions: () => undefined,
	})
	return { registry, config, events, signal: new AbortController().signal }
}

test('styleLibrary.confirm succeeds without any trials and enforces 3-step + confirmed-sample gates', async () => {
	const { registry, signal } = await setupCommandRegistry()
	const style = await store.create({ name: 'confirm-gate' })
	await uploadReferences(style.id, ['heroine'])

	await expect(
		registry.run('styleLibrary.confirm', { styleId: style.id }, signal),
	).rejects.toMatchObject({
		code: 'invalid_state',
		message: '分析还没有跑完，等三步全部完成后再确认入库',
	})

	await store.update(style.id, (draft) => {
		for (const step of Object.values(draft.steps)) step.state = 'done'
	})
	await expect(
		registry.run('styleLibrary.confirm', { styleId: style.id }, signal),
	).rejects.toMatchObject({
		code: 'invalid_state',
		message: '还没有确认任何样本，先在样本区挑出要保留的样本再确认入库',
	})

	await store.update(style.id, (draft) => {
		draft.references.push({
			id: 'sample-ok',
			file: 'samples/sample-ok.webp',
			assetType: 'sprite',
			color: 'color',
			origin: 'sample',
			classificationEdited: false,
			sampleStatus: 'confirmed',
			sampleSource: 'original',
		})
	})

	const confirmed = (await registry.run(
		'styleLibrary.confirm',
		{
			styleId: style.id,
			generatedDescription: '画法：修改后\n不要：不要模糊。',
		},
		signal,
	)) as StyleRecord
	expect(confirmed.status).toBe('ready')
	expect(confirmed.version).toBe(1)
	expect(confirmed.trials).toEqual([])
	expect(confirmed.generatedDescription).toBe('画法：修改后\n不要：不要模糊。')

	// Confirm gate error survives IPC boundary verbatim.
	const unready = await store.create({ name: 'ipc-boundary' })
	let caught: unknown
	try {
		await registry.run('styleLibrary.confirm', { styleId: unready.id }, signal)
	} catch (error) {
		caught = error
	}
	const wire = creatorCommandError(caught)
	expect(wire.code).toBe('invalid_state')
	expect(wire.message).toBe('分析还没有跑完，等三步全部完成后再确认入库')
})

test('试画生成成功后下载失败，刷新书库和重开后只补下载', async () => {
	const { registry, config, signal } = await setupCommandRegistry()
	await config.update({
		models: {
			image: {
				baseUrl: 'https://relay.invalid/v1',
				apiKey: 'fixture',
				model: imageModel,
				retries: 0,
			},
		},
	})
	const style = await store.create({ name: '下载恢复' })
	const input = { styleId: style.id, assetType: 'scene', prompt: '雨中的庭院' }
	const image = await sampleWebp('trial-out')
	let generations = 0
	let restored = false
	vi.stubGlobal('fetch', async (url: RequestInfo | URL, init?: RequestInit) => {
		const req = new Request(url, init)
		if (req.method === 'POST') {
			generations++
			return Response.json({
				data: [{ url: 'https://relay.invalid/v1/picture.png' }],
			})
		}
		return restored
			? new Response(new Uint8Array(image))
			: new Response(null, { status: 503 })
	})
	await expect(
		registry.run('styleLibrary.drawTrial', input, signal),
	).rejects.toMatchObject({ code: 'network' })
	expect((await store.get(style.id)).trials).toHaveLength(0)
	restored = true
	const reopened = await setupCommandRegistry()
	await reopened.registry.run('styleLibrary.drawTrial', input, signal)
	expect((await store.get(style.id)).trials).toMatchObject([
		{ prompt: input.prompt },
	])
	expect(generations).toBe(1)
})

test('drawTrial and deleteTrial select refs by referenceMode, attach identity ref, persist files and clean up on delete', async () => {
	const { registry, config, signal } = await setupCommandRegistry()
	await config.update({
		models: {
			image: {
				baseUrl: 'https://relay.invalid/v1',
				apiKey: 'offline-placeholder',
				model: imageModel,
				nativeMaxEdge: 1536,
				concurrency: 1,
				retries: 0,
				quality: 'low',
				postProcess: 'off',
				upscaleTier: 'anime',
			},
		},
	})
	const style = await store.create({ name: 'manual-trial' })
	const origBytes = await referencePng('heroine')
	const sampleBytes = await sampleWebp('sample-sprite')
	const sceneSampleBytes = await sampleWebp('sample-scene')
	await store.addReference(style.id, {
		fileName: 'heroine.png',
		bytes: origBytes,
	})
	await store.update(style.id, (draft) => {
		draft.generatedDescription = '画法：赛璐璐平涂\n不要：不要厚涂。'
		draft.steps.classify = { state: 'done' }
		draft.steps.describe = { state: 'done' }
		draft.steps.samples = { state: 'done' }
		draft.references.push(
			{
				id: 'samp-sprite',
				file: 'samples/samp-sprite.webp',
				assetType: 'sprite',
				color: 'color',
				origin: 'sample',
				classificationEdited: false,
				sampleStatus: 'pending',
				sampleSource: 'original',
			},
			{
				id: 'samp-scene',
				file: 'samples/samp-scene.webp',
				assetType: 'scene',
				color: 'color',
				origin: 'sample',
				classificationEdited: false,
				sampleStatus: 'confirmed',
				sampleSource: 'converted',
			},
		)
	})
	await writeFile(
		join(stylesDir, style.id, 'samples', 'samp-sprite.webp'),
		sampleBytes,
	)
	await writeFile(
		join(stylesDir, style.id, 'samples', 'samp-scene.webp'),
		sceneSampleBytes,
	)

	// Rejects while analysis is running (real in-flight startAnalysis).
	strictReplayEnv()
	const busyStyle = await store.create({ name: 'busy-style' })
	await uploadReferences(busyStyle.id, ['rival'])
	const busyGate = Promise.withResolvers<void>()
	const busyEntered = Promise.withResolvers<void>()
	const busyRun = startAnalysis(
		runnerHarness({
			scenario: 'review-retry-pass',
			holdAt: 0,
			onHoldEntered: () => busyEntered.resolve(),
			holdRelease: busyGate.promise,
		}).deps,
		busyStyle.id,
	)
	await busyEntered.promise
	await expect(
		registry.run(
			'styleLibrary.drawTrial',
			{ styleId: busyStyle.id, assetType: 'sprite', prompt: '一名少女站立' },
			signal,
		),
	).rejects.toMatchObject({ code: 'invalid_state' })
	stopAnalysis(busyStyle.id)
	busyGate.resolve()
	await busyRun
	vi.unstubAllEnvs()
	vi.stubEnv('NL_REPLAY', '')
	vi.unstubAllGlobals()
	const requests: { prompt: string; imageCount: number }[] = []
	const outWebp = await sampleWebp('trial-out')
	vi.stubGlobal(
		'fetch',
		async (input: RequestInfo | URL, init?: RequestInit) => {
			const req = new Request(input, init)
			const isMultipart = req.headers
				.get('content-type')
				?.startsWith('multipart/')
			if (isMultipart) {
				const fd = await req.formData()
				const images = [...fd.entries()].filter(
					([key]) => key === 'image' || key === 'image[]',
				)
				requests.push({
					prompt: String(fd.get('prompt') ?? ''),
					imageCount: images.length,
				})
			} else {
				const body = (await req.json()) as {
					prompt?: string
					image?: unknown[]
				}
				requests.push({
					prompt: String(body.prompt ?? ''),
					imageCount: Array.isArray(body.image) ? body.image.length : 0,
				})
			}
			return Response.json({
				data: [{ b64_json: outWebp.toString('base64') }],
			})
		},
	)

	// 1) samples mode + characterReference + characterDescription
	const identityBytes = await referencePng('hero')
	const afterDraw1 = (await registry.run(
		'styleLibrary.drawTrial',
		{
			styleId: style.id,
			assetType: 'sprite',
			prompt: '一名少年站在原地',
			characterDescription: '蓝发、琥珀眼、白色校服',
			characterReference: {
				fileName: 'hero-id.png',
				bytesBase64: identityBytes.toString('base64'),
			},
		},
		signal,
	)) as StyleRecord

	expect(afterDraw1.trials).toHaveLength(1)
	const t1 = afterDraw1.trials[0]
	expect(t1.assetType).toBe('sprite')
	expect(t1.prompt).toBe('一名少年站在原地')
	expect(t1.characterDescription).toBe('蓝发、琥珀眼、白色校服')
	expect(t1.file).toMatch(/^trials\/[a-f0-9]+\.webp$/)
	expect(t1.characterReference).toMatch(/^trials\/[a-f0-9]+-ref\.png$/)
	await access(join(stylesDir, style.id, t1.file))
	if (t1.characterReference)
		await access(join(stylesDir, style.id, t1.characterReference))
	expect(requests[0].imageCount).toBe(2) // 1 sprite sample ref + 1 identity ref
	expect(requests[0].prompt).toContain('character identity reference')
	expect(requests[0].prompt).toContain('蓝发、琥珀眼、白色校服')
	expect(requests[0].prompt).toContain('一名少年站在原地')

	// 2) originals mode for scene (no scene originals -> 0 refs, 16:9 scene prompt).
	await registry.run(
		'styleLibrary.setReferenceMode',
		{ styleId: style.id, mode: 'originals' },
		signal,
	)
	const afterDraw2 = (await registry.run(
		'styleLibrary.drawTrial',
		{
			styleId: style.id,
			assetType: 'scene',
			prompt: '清晨无人的木桥',
		},
		signal,
	)) as StyleRecord
	expect(afterDraw2.trials).toHaveLength(2)
	expect(requests[1].imageCount).toBe(0)
	expect(requests[1].prompt).toContain('清晨无人的木桥')

	// Delete trial removes record and both trial + characterReference files.
	const afterDelete = (await registry.run(
		'styleLibrary.deleteTrial',
		{ styleId: style.id, trialId: t1.id },
		signal,
	)) as StyleRecord
	expect(afterDelete.trials).toHaveLength(1)
	await expect(
		access(join(stylesDir, style.id, t1.file)),
	).rejects.toMatchObject({
		code: 'ENOENT',
	})
	if (t1.characterReference) {
		await expect(
			access(join(stylesDir, style.id, t1.characterReference)),
		).rejects.toMatchObject({ code: 'ENOENT' })
	}
})

test('composeTrialPrompt replays polish and suggest modes via strict cassette and rejects empty polish', async () => {
	strictReplayEnv()
	const { registry, config, signal } = await setupCommandRegistry()
	const trialVision = visionFor('trial-commands')
	await config.update({
		models: {
			visual: {
				...connection,
				model: trialVision.model,
				inheritFast: false,
			},
		},
	})
	const style = await store.create({ name: 'compose-test' })
	await uploadReferences(style.id, referenceKeys)
	await runClassify(stepContext(style.id, 'trial-commands'))
	await runDescribe(stepContext(style.id, 'trial-commands'))

	await expect(
		registry.run(
			'styleLibrary.composeTrialPrompt',
			{ styleId: style.id, assetType: 'sprite', mode: 'polish', prompt: '   ' },
			signal,
		),
	).rejects.toMatchObject({ code: 'invalid_state' })

	const polished = (await registry.run(
		'styleLibrary.composeTrialPrompt',
		{
			styleId: style.id,
			assetType: 'sprite',
			mode: 'polish',
			prompt: '少女站在教室窗边',
			characterDescription: '黑长发，红瞳',
		},
		signal,
	)) as { prompt: string }
	expect(polished.prompt.length).toBeGreaterThan(0)

	const suggested = (await registry.run(
		'styleLibrary.composeTrialPrompt',
		{
			styleId: style.id,
			assetType: 'scene',
			mode: 'suggest',
		},
		signal,
	)) as { prompt: string }
	expect(suggested.prompt.length).toBeGreaterThan(0)
})

test('uploadReference resets completed steps, deleteReference clears classify failure, discard-all resets samples step', async () => {
	const { registry, signal } = await setupCommandRegistry()
	const style = (await registry.run(
		'styleLibrary.create',
		{ name: '  原始画风  ' },
		signal,
	)) as StyleRecord
	expect(style.name).toBe('原始画风')

	await store.update(style.id, (draft) => {
		draft.status = 'ready'
		draft.version = 1
		for (const step of Object.values(draft.steps)) step.state = 'done'
		draft.references.push({
			id: 'sample-1',
			file: 'samples/sample-1.webp',
			assetType: 'sprite',
			color: 'color',
			origin: 'sample',
			classificationEdited: false,
			sampleStatus: 'pending',
		})
	})

	const afterUpload = (await registry.run(
		'styleLibrary.uploadReference',
		{
			styleId: style.id,
			fileName: 'new.png',
			bytesBase64: (await referencePng('heroine')).toString('base64'),
		},
		signal,
	)) as StyleRecord
	expect(afterUpload.status).toBe('analyzing')
	for (const step of Object.values(afterUpload.steps))
		expect(step.state).toBe('pending')

	const uploadedRef = afterUpload.references.find(
		(r) => r.origin === 'original',
	)
	expect(uploadedRef).toBeDefined()
	if (!uploadedRef) throw new Error('expected uploadedRef')
	await store.update(style.id, (draft) => {
		draft.steps.classify = { state: 'failed', error: '1 / 1 张参考图分类失败' }
		draft.status = 'needs_attention'
	})
	const afterDelete = (await registry.run(
		'styleLibrary.deleteReference',
		{ styleId: style.id, referenceId: uploadedRef.id },
		signal,
	)) as StyleRecord
	expect(afterDelete.steps.classify.state).toBe('pending')

	await store.update(style.id, (draft) => {
		for (const step of Object.values(draft.steps)) step.state = 'done'
		draft.status = 'review'
	})
	const afterDiscardAll = (await registry.run(
		'styleLibrary.confirmSamples',
		{ styleId: style.id, keep: [], discard: ['sample-1'] },
		signal,
	)) as StyleRecord
	expect(afterDiscardAll.steps.samples.state).toBe('pending')
	expect(afterDiscardAll.status).toBe('analyzing')
})

test('conversion persists candidate bytes before review so stop/crash during review does not re-render on resume', async () => {
	const style = await store.create({ name: 'pre-review-persist' })
	const pngBytes = await referencePng('rival')
	await store.addReference(style.id, { fileName: 'rival.png', bytes: pngBytes })
	await store.update(style.id, (draft) => {
		draft.generatedDescription = '画法：赛璐璐平涂\n不要：不要灰调。'
		draft.steps.classify = { state: 'done' }
		draft.steps.describe = { state: 'done' }
		const orig = draft.references[0]
		orig.assetType = 'sprite'
		orig.cleanSprite = false
		orig.classified = true
		orig.figures = [
			{ locator: 'the character', gender: 'female', age: 'adult' },
		]
		orig.tags = { gender: 'female', age: 'adult' }
		draft.fillDesigns = [
			{
				key: 'fill:female:0',
				gender: 'female',
				age: 'teen',
				name: '林晚',
				hair: '黑长直',
				eyes: '紫眼',
				build: '纤细',
				costume: '校服',
				colors: { hair: '黑', eyes: '紫', clothing: '白' },
			},
			{
				key: 'fill:female:1',
				gender: 'female',
				age: 'child',
				name: '叶芽',
				hair: '棕发',
				eyes: '橙眼',
				build: '娇小',
				costume: '连衣裙',
				colors: { hair: '棕', eyes: '橙', clothing: '蓝' },
			},
			{
				key: 'fill:male:2',
				gender: 'male',
				age: 'teen',
				name: '周屿',
				hair: '蓝短发',
				eyes: '灰眼',
				build: '修长',
				costume: '衬衫',
				colors: { hair: '蓝', eyes: '灰', clothing: '白' },
			},
			{
				key: 'fill:male:3',
				gender: 'male',
				age: 'adult',
				name: '顾言',
				hair: '银发',
				eyes: '琥珀眼',
				build: '挺拔',
				costume: '西装',
				colors: { hair: '银', eyes: '琥珀', clothing: '藏青' },
			},
			{
				key: 'fill:male:4',
				gender: 'male',
				age: 'child',
				name: '陆沉',
				hair: '栗发',
				eyes: '蓝眼',
				build: '娇小',
				costume: '卫衣',
				colors: { hair: '栗', eyes: '蓝', clothing: '黄' },
			},
		]
	})

	const controller = new AbortController()
	const candidateBytes = await sampleWebp('paid-conversion-once')
	let renderCount = 0
	let reviewCalls = 0

	vi.stubGlobal('fetch', async () => {
		reviewCalls += 1
		if (reviewCalls === 1) {
			// First review aborts (stop/crash mid-review after render already completed).
			controller.abort()
			throw new DOMException('Aborted', 'AbortError')
		}
		return kernelSse('submit_sample_review', { pass: true, issues: [] })
	})

	const renderOnce = async () => {
		renderCount += 1
		return { bytes: candidateBytes }
	}

	await expect(
		runSamples(
			stepContext(style.id, 'happy', {
				signal: controller.signal,
				render: renderOnce,
			}),
		),
	).rejects.toThrow()
	expect(renderCount).toBe(1)
	expect(reviewCalls).toBe(1)

	// Resume with a fresh signal: render must NOT be called again for the conversion!
	let fillRenderCount = 0
	await runSamples(
		stepContext(style.id, 'happy', {
			render: async (prompt) => {
				if (prompt.includes('Redraw')) {
					renderCount += 1
				} else {
					fillRenderCount += 1
				}
				return { bytes: await sampleWebp(`fill-${fillRenderCount}`) }
			},
		}),
	)
	expect(renderCount).toBe(1)
	const final = await store.get(style.id)
	expect(final.references.some((r) => r.sampleSource === 'converted')).toBe(
		true,
	)
})

test('dropped conversion slot is persisted and skipped on resume, but cleared on deliberate discard-all regenerate', async () => {
	const { registry, signal } = await setupCommandRegistry()
	const style = await store.create({ name: 'dropped-slot-persist' })
	const pngBytes = await referencePng('rival')
	const heroineBytes = await referencePng('heroine')
	await store.addReference(style.id, { fileName: 'rival.png', bytes: pngBytes })
	await store.addReference(style.id, {
		fileName: 'heroine.png',
		bytes: heroineBytes,
	})
	await store.update(style.id, (draft) => {
		draft.generatedDescription = '画法：赛璐璐平涂\n不要：不要灰调。'
		draft.steps.classify = { state: 'done' }
		draft.steps.describe = { state: 'done' }
		draft.references[0].assetType = 'sprite'
		draft.references[0].cleanSprite = false
		draft.references[0].classified = true
		draft.references[0].figures = [
			{ locator: 'the character', gender: 'female', age: 'adult' },
		]
		draft.references[0].tags = { gender: 'female', age: 'adult' }
		draft.references[1].assetType = 'sprite'
		draft.references[1].cleanSprite = true
		draft.references[1].classified = true
		draft.references[1].tags = { gender: 'female', age: 'teen' }
		// Pre-seed fillDesigns so fill-up doesn't need vision design call.
		draft.fillDesigns = [
			{
				key: 'fill:female:0',
				gender: 'female',
				age: 'teen',
				name: '林晚',
				hair: '黑长直',
				eyes: '紫眼',
				build: '纤细',
				costume: '校服',
				colors: { hair: '黑', eyes: '紫', clothing: '白' },
			},
			{
				key: 'fill:female:1',
				gender: 'female',
				age: 'adult',
				name: '苏晴',
				hair: '金发',
				eyes: '绿眼',
				build: '高挑',
				costume: '风衣',
				colors: { hair: '金', eyes: '绿', clothing: '杏' },
			},
			{
				key: 'fill:male:2',
				gender: 'male',
				age: 'teen',
				name: '周屿',
				hair: '蓝短发',
				eyes: '灰眼',
				build: '修长',
				costume: '衬衫',
				colors: { hair: '蓝', eyes: '灰', clothing: '白' },
			},
			{
				key: 'fill:male:3',
				gender: 'male',
				age: 'adult',
				name: '顾言',
				hair: '银发',
				eyes: '琥珀眼',
				build: '挺拔',
				costume: '西装',
				colors: { hair: '银', eyes: '琥珀', clothing: '藏青' },
			},
			{
				key: 'fill:male:4',
				gender: 'male',
				age: 'child',
				name: '陆沉',
				hair: '栗色短发',
				eyes: '蓝眼',
				build: '娇小',
				costume: '卫衣',
				colors: { hair: '栗', eyes: '蓝', clothing: '黄' },
			},
		]
	})

	let reviewDecision = false
	vi.stubGlobal('fetch', async () =>
		kernelSse(
			'submit_sample_review',
			reviewDecision
				? { pass: true, issues: [] }
				: { pass: false, issues: ['姿势不对'] },
		),
	)

	let convertCalls = 0
	let fillCalls = 0
	// Fail on first fill-up render after rival conversion fails twice and is dropped.
	await expect(
		runSamples(
			stepContext(style.id, 'happy', {
				render: async (prompt) => {
					if (prompt.includes('Redraw')) {
						convertCalls += 1
						return { bytes: await sampleWebp(`conv-${convertCalls}`) }
					}
					fillCalls += 1
					if (fillCalls === 1) {
						return { error: { code: 'network', message: 'fail fill' } }
					}
					return { bytes: await sampleWebp(`fill-${fillCalls}`) }
				},
			}),
		),
	).rejects.toThrow()

	expect(convertCalls).toBe(2) // attempt 1 + attempt 2 -> dropped
	let current = await store.get(style.id)
	expect(current.droppedSampleSlots).toHaveLength(1)

	// Resume: dropped conversion must NOT be retried!
	reviewDecision = true
	await runSamples(
		stepContext(style.id, 'happy', {
			render: async (prompt) => {
				if (prompt.includes('Redraw')) convertCalls += 1
				else fillCalls += 1
				return { bytes: await sampleWebp(`resume-${fillCalls}`) }
			},
		}),
	)
	expect(convertCalls).toBe(2)

	// Deliberate regenerate: discard all samples via confirmSamples -> droppedSampleSlots cleared.
	current = await store.get(style.id)
	const allSampleIds = current.references
		.filter((r) => r.origin === 'sample')
		.map((r) => r.id)
	const afterDiscard = (await registry.run(
		'styleLibrary.confirmSamples',
		{ styleId: style.id, keep: [], discard: allSampleIds },
		signal,
	)) as StyleRecord
	expect(afterDiscard.steps.samples.state).toBe('pending')
	expect((await store.get(style.id)).droppedSampleSlots).toEqual([])

	// Re-running runSamples now retries the previously dropped conversion slot!
	await runSamples(
		stepContext(style.id, 'happy', {
			render: async (prompt) => {
				if (prompt.includes('Redraw')) convertCalls += 1
				else fillCalls += 1
				return { bytes: await sampleWebp(`regen-${convertCalls}-${fillCalls}`) }
			},
		}),
	)
	expect(convertCalls).toBe(3)
})

test('startAnalysis rejects while drawTrial is in flight, and deleteStyle aborts/waits for in-flight drawTrial without recreating directory', async () => {
	const { registry, config, signal } = await setupCommandRegistry()
	await config.update({
		models: {
			image: {
				baseUrl: 'https://relay.invalid/v1',
				apiKey: 'offline-placeholder',
				model: imageModel,
				nativeMaxEdge: 1536,
				concurrency: 1,
				retries: 0,
				quality: 'low',
				postProcess: 'off',
				upscaleTier: 'anime',
			},
		},
	})
	const style = await store.create({ name: 'mutex-and-delete' })
	await uploadReferences(style.id, ['heroine'])
	await store.update(style.id, (draft) => {
		draft.generatedDescription = '画法：赛璐璐平涂\n不要：不要灰调。'
		draft.steps.classify = { state: 'done' }
		draft.steps.describe = { state: 'done' }
		draft.steps.samples = { state: 'done' }
	})

	const gate = Promise.withResolvers<void>()
	const entered = Promise.withResolvers<void>()
	const outWebp = await sampleWebp('trial-gate')
	vi.stubGlobal(
		'fetch',
		async (_input: RequestInfo | URL, init?: RequestInit) => {
			entered.resolve()
			const deferred = Promise.withResolvers<void>()
			const onAbort = () =>
				deferred.reject(new DOMException('Aborted', 'AbortError'))
			if (init?.signal?.aborted) onAbort()
			else init?.signal?.addEventListener('abort', onAbort, { once: true })
			void gate.promise.then(() => deferred.resolve())
			await deferred.promise
			return Response.json({
				data: [{ b64_json: outWebp.toString('base64') }],
			})
		},
	)

	const drawPromise = registry.run(
		'styleLibrary.drawTrial',
		{ styleId: style.id, assetType: 'sprite', prompt: '一名少女站立' },
		signal,
	)
	await entered.promise

	// startAnalysis must reject atomically while drawTrial is in flight.
	await expect(
		registry.run('styleLibrary.startAnalysis', { styleId: style.id }, signal),
	).rejects.toMatchObject({
		code: 'invalid_state',
		message: '试画正在进行中，请等待试画完成后再开始分析',
	})

	// deleteStyle aborts and waits for in-flight drawTrial; directory stays deleted.
	const deletePromise = registry.run(
		'styleLibrary.deleteStyle',
		{ styleId: style.id },
		signal,
	)
	await expect(drawPromise).rejects.toBeDefined()
	await expect(deletePromise).resolves.toMatchObject({ removed: true })
	gate.resolve()

	await expect(access(join(stylesDir, style.id))).rejects.toMatchObject({
		code: 'ENOENT',
	})
})

test('orphan final sample is adopted on resume and orphan trial files are cleaned on load', async () => {
	// 1) Orphan trial file cleaned on store.get().
	const style = await store.create({ name: 'orphan-cleanup' })
	await uploadReferences(style.id, ['rival'])
	const orphanTrial = join(stylesDir, style.id, 'trials', 'orphan-crash.webp')
	await writeFile(orphanTrial, Buffer.from('orphan'))
	await store.get(style.id)
	await expect(access(orphanTrial)).rejects.toMatchObject({ code: 'ENOENT' })

	// 2) Orphan converted sample file on disk matching slotRefId(slot) is adopted without rendering or reviewing.
	const current = await store.get(style.id)
	const orig = current.references[0]
	const slot = `convert:sprite:${orig.id}:0`
	const refId = createHash('sha256').update(slot).digest('hex').slice(0, 12)
	await store.update(style.id, (draft) => {
		draft.generatedDescription = '画法：赛璐璐平涂\n不要：不要灰调。'
		draft.steps.classify = { state: 'done' }
		draft.steps.describe = { state: 'done' }
		draft.references[0].assetType = 'sprite'
		draft.references[0].cleanSprite = false
		draft.references[0].classified = true
		draft.references[0].figures = [
			{ locator: 'the character', gender: 'female', age: 'adult' },
		]
		draft.references[0].tags = { gender: 'female', age: 'adult' }
		draft.fillDesigns = [
			{
				key: 'fill:female:0',
				gender: 'female',
				age: 'teen',
				name: '林晚',
				hair: '黑长直',
				eyes: '紫眼',
				build: '纤细',
				costume: '校服',
				colors: { hair: '黑', eyes: '紫', clothing: '白' },
			},
			{
				key: 'fill:female:1',
				gender: 'female',
				age: 'child',
				name: '叶芽',
				hair: '棕发',
				eyes: '橙眼',
				build: '娇小',
				costume: '连衣裙',
				colors: { hair: '棕', eyes: '橙', clothing: '蓝' },
			},
			{
				key: 'fill:male:2',
				gender: 'male',
				age: 'teen',
				name: '周屿',
				hair: '蓝短发',
				eyes: '灰眼',
				build: '修长',
				costume: '衬衫',
				colors: { hair: '蓝', eyes: '灰', clothing: '白' },
			},
			{
				key: 'fill:male:3',
				gender: 'male',
				age: 'adult',
				name: '顾言',
				hair: '银发',
				eyes: '琥珀眼',
				build: '挺拔',
				costume: '西装',
				colors: { hair: '银', eyes: '琥珀', clothing: '藏青' },
			},
			{
				key: 'fill:male:4',
				gender: 'male',
				age: 'child',
				name: '陆沉',
				hair: '栗发',
				eyes: '蓝眼',
				build: '娇小',
				costume: '卫衣',
				colors: { hair: '栗', eyes: '蓝', clothing: '黄' },
			},
		]
	})
	const samplesDir = join(stylesDir, style.id, 'samples')
	await mkdir(samplesDir, { recursive: true })
	const orphanSampleBytes = await sampleWebp('adopted-converted')
	await writeFile(join(samplesDir, `${refId}.webp`), orphanSampleBytes)

	let convertRenderCalled = false
	let reviewCalled = false
	vi.stubGlobal('fetch', async () => {
		reviewCalled = true
		throw new Error('review should not be called for adopted conversion')
	})
	await runSamples(
		stepContext(style.id, 'happy', {
			render: async (prompt) => {
				if (prompt.includes('Redraw')) convertRenderCalled = true
				return { bytes: await sampleWebp('fill-only') }
			},
		}),
	)
	expect(convertRenderCalled).toBe(false)
	expect(reviewCalled).toBe(false)
	const afterAdopt = await store.get(style.id)
	const adopted = afterAdopt.references.find((r) => r.id === refId)
	expect(adopted).toBeDefined()
	expect(adopted?.sampleSource).toBe('converted')
	expect(adopted?.sourceReferenceId).toBe(orig.id)
})

test('describe rejects empty avoid array via schema/validation and always emits two-line wire format', async () => {
	const style = await store.create({ name: 'describe-avoid-nonempty' })
	await uploadReferences(style.id, ['heroine'])

	let calls = 0
	vi.stubGlobal('fetch', async () => {
		calls += 1
		if (calls === 1) {
			// First response returns empty avoid -> kernel rejects schema (minItems: 1) and retries turn.
			return kernelSse('submit_style_description', {
				painting: '线稿为纯黑细线，赛璐璐平涂，暗部深。',
				avoid: [],
			})
		}
		return kernelSse('submit_style_description', {
			painting: '线稿为纯黑细线，赛璐璐平涂，暗部深。',
			avoid: ['不要厚涂笔触'],
		})
	})

	await runDescribe(stepContext(style.id, 'happy'))
	const current = await store.get(style.id)
	expect(calls).toBe(2)
	expect(current.generatedDescription).toBe(
		'画法：线稿为纯黑细线，赛璐璐平涂，暗部深。\n不要：不要厚涂笔触。',
	)
})

test('stopAnalysis waits for in-flight runner unwind so immediate drawTrial does not race', async () => {
	strictReplayEnv()
	const { registry, config, signal } = await setupCommandRegistry()
	await config.update({
		models: {
			visual: {
				...connection,
				model: visionFor('review-retry-pass').model,
				inheritFast: false,
			},
			image: {
				baseUrl: 'https://relay.invalid/v1',
				apiKey: 'offline-placeholder',
				model: imageModel,
				nativeMaxEdge: 1536,
				concurrency: 1,
				retries: 0,
				quality: 'low',
				postProcess: 'off',
				upscaleTier: 'anime',
			},
		},
	})
	const style = await store.create({ name: 'stop-then-draw' })
	await uploadReferences(style.id, ['rival'])
	await store.update(style.id, (draft) => {
		draft.generatedDescription = '画法：赛璐璐平涂\n不要：不要灰调。'
		draft.steps.classify = { state: 'done' }
		draft.steps.describe = { state: 'done' }
		draft.references[0].assetType = 'sprite'
		draft.references[0].cleanSprite = false
		draft.references[0].classified = true
		draft.references[0].figures = [
			{ locator: 'the character', gender: 'female', age: 'adult' },
		]
	})

	const runnerGate = Promise.withResolvers<void>()
	const runnerEntered = Promise.withResolvers<void>()
	const runPromise = startAnalysis(
		runnerHarness({
			scenario: 'review-retry-pass',
			holdAt: 0,
			onHoldEntered: () => runnerEntered.resolve(),
			holdRelease: runnerGate.promise,
		}).deps,
		style.id,
	)
	await runnerEntered.promise
	// drawTrial rejected while runner is active.
	await expect(
		registry.run(
			'styleLibrary.drawTrial',
			{ styleId: style.id, assetType: 'sprite', prompt: '一名少女站立' },
			signal,
		),
	).rejects.toMatchObject({ code: 'invalid_state' })

	// stopAnalysis awaits runner unwind cleanly.
	await registry.run('styleLibrary.stopAnalysis', { styleId: style.id }, signal)
	await runPromise
	runnerGate.resolve()
	expect((await store.get(style.id)).steps.samples.state).toBe('pending')
})

test('user correcting a misclassified clean sprite to cg clears cleanSprite and converts both sprite and 16:9 cg', async () => {
	const { registry, signal } = await setupCommandRegistry()
	const style = await store.create({ name: '误判修正测试' })
	await store.addReference(style.id, {
		fileName: 'illus.png',
		bytes: await referencePng('festival'),
	})
	// 模拟分类把插画误判为干净立绘（cleanSprite=true 且无 figures）
	await store.update(style.id, (draft) => {
		draft.generatedDescription = '画法：赛璐璐平涂\n不要：不要灰调。'
		draft.steps.classify = { state: 'done' }
		draft.steps.describe = { state: 'done' }
		const ref = draft.references[0]
		ref.classified = true
		ref.assetType = 'sprite'
		ref.cleanSprite = true
		ref.tags = { gender: 'female', age: 'teen' }
		delete ref.figures
	})

	const refId = (await store.get(style.id)).references[0].id
	await registry.run(
		'styleLibrary.updateReference',
		{ styleId: style.id, referenceId: refId, assetType: 'cg' },
		signal,
	)
	const edited = (await store.get(style.id)).references[0]
	expect(edited.assetType).toBe('cg')
	expect(edited.cleanSprite).toBe(false)
	expect(edited.classificationEdited).toBe(true)

	const renderedPrompts: string[] = []
	vi.stubGlobal(
		'fetch',
		async (_url: RequestInfo | URL, init?: RequestInit) => {
			const body = String(init?.body ?? '')
			if (body.includes('submit_fill_designs')) {
				return kernelSse('submit_fill_designs', {
					characters: Array.from({ length: 5 }, (_, idx) => ({
						name: `补画角色${idx}`,
						gender: idx < 3 ? 'male' : 'female',
						age: 'teen',
						hair: '短发',
						eyes: '深色瞳',
						build: '标准体型',
						costume: '日常校服',
						colors: { hair: '黑', eyes: '棕', clothing: '藏青' },
					})),
				})
			}
			return kernelSse('submit_sample_review', { pass: true, issues: [] })
		},
	)
	try {
		await runSamples(
			stepContext(style.id, 'happy', {
				render: async (prompt) => {
					renderedPrompts.push(prompt)
					return { bytes: await sampleWebp(`fix-${renderedPrompts.length}`) }
				},
			}),
		)
	} finally {
		vi.unstubAllGlobals()
	}
	const finalStyle = await store.get(style.id)
	const samples = finalStyle.references.filter((r) => r.origin === 'sample')
	// 不会把误判的原图当干净立绘直用（sampleSource='original'），而是同时产出转立绘 + 16:9 CG
	expect(samples.some((s) => s.sampleSource === 'original')).toBe(false)
	expect(
		samples.some(
			(s) => s.assetType === 'sprite' && s.sampleSource === 'converted',
		),
	).toBe(true)
	expect(
		samples.some((s) => s.assetType === 'cg' && s.sampleSource === 'converted'),
	).toBe(true)
	expect(
		renderedPrompts.some((p) => p.includes('standing character sprite')),
	).toBe(true)
	expect(
		renderedPrompts.some((p) => p.includes('16:9 full scene illustration')),
	).toBe(true)
})
