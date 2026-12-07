import { createHash } from 'node:crypto'
import { access, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import { createConfigStore } from '../../packages/creator/src/config'
import {
	creatorCommandError,
	type EventEnvelope,
} from '../../packages/creator/src/contract'
import { createRegistry } from '../../packages/creator/src/registry'
import { runClassify } from '../../packages/creator/src/style-library/analysis/classify'
import { runDescribe } from '../../packages/creator/src/style-library/analysis/describe'
import {
	type RunnerDeps,
	resumeAnalysis,
	startAnalysis,
	stopAnalysis,
} from '../../packages/creator/src/style-library/analysis/runner'
import { pickStyleReferences } from '../../packages/creator/src/style-library/analysis/steps'
import { redrawTrial } from '../../packages/creator/src/style-library/analysis/trial'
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
	stepFailureSummary,
	type UsageRecorder,
} from '../../packages/creator/src/style-library/types'
import {
	imageModel,
	type RenderCall,
	referenceKeys,
	renderFor,
	runnerReferenceKeys,
	strictImageFetch,
} from '../fixtures/cassettes/style-library/fixture'
import { referencePng } from '../fixtures/cassettes/style-library/images'
import { visionFor } from '../fixtures/cassettes/style-library/provider'
import { createTestCipher } from '../fixtures/test-cipher'

/**
 * 画风库单元测试：存储/导出走真 store（临时目录），分析四步走合成录制
 * （tests/fixtures/cassettes/style-library，NL_REPLAY=strict 回放，
 * 任何脱漏的请求都会 fail closed）。
 */

let directory: string
let stylesDir: string
let store: StyleLibraryStore

beforeEach(async () => {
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

test('create initializes status, steps and version', async () => {
	const style = await store.create({ name: '柚子社', userDescription: '鲜艳' })
	expect(style.status).toBe('analyzing')
	expect(style.version).toBe(0)
	expect(style.referenceMode).toBe('samples')
	for (const step of Object.values(style.steps))
		expect(step.state).toBe('pending')
	expect(style.references).toEqual([])
})

test('mono images never become style references in the work export', async () => {
	const style = await store.create({ name: 'mono-test' })
	await uploadReferences(style.id, ['heroine', 'ink'])
	// The second upload is the ink image; files land at originals/<refId>.png,
	// so track it by position in the references list.
	const inkId = (await store.get(style.id)).references[1].id
	await store.update(style.id, (draft) => {
		for (const reference of draft.references) {
			if (reference.id === inkId) reference.color = 'mono'
		}
	})
	const current = await store.get(style.id)
	expect(
		current.references.some((reference) => reference.color === 'mono'),
	).toBe(true)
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
		draft.generatedDescription = '线条：生成段'
	})
	const samplesMode = exportStyleForWork(await store.get(style.id), stylesDir)
	expect(samplesMode.referenceMode).toBe('samples')
	expect(samplesMode.version).toBe(2)
	expect(
		samplesMode.references.map((reference) => reference.referenceId),
	).toEqual(['sample-confirmed'])
	expect(samplesMode.references[0].origin).toBe('sample')
	expect(samplesMode.references[0].absolutePath).toBe(
		join(stylesDir, style.id, 'samples/sample-confirmed.webp'),
	)
	expect(samplesMode.references[0].tags).toEqual({
		gender: 'female',
		age: 'teen',
	})

	await store.update(style.id, (draft) => {
		draft.referenceMode = 'originals'
	})
	const originalsMode = exportStyleForWork(await store.get(style.id), stylesDir)
	expect(originalsMode.references.length).toBe(1)
	expect(originalsMode.references[0].origin).toBe('original')
	expect(originalsMode.references[0].assetType).toBe('sprite')
})

test('export description merges user and generated text with the user first', async () => {
	const style = await store.create({
		name: 'desc-test',
		userDescription: '用户要求鲜艳',
	})
	await store.update(style.id, (draft) => {
		draft.generatedDescription = '线条：细线\n上色：平涂'
	})
	const exported = exportStyleForWork(await store.get(style.id), stylesDir)
	expect(exported.description).toBe('用户要求鲜艳\n线条：细线\n上色：平涂')

	await store.update(style.id, (draft) => {
		draft.userDescription = ''
	})
	const generatedOnly = exportStyleForWork(await store.get(style.id), stylesDir)
	expect(generatedOnly.description).toBe('线条：细线\n上色：平涂')
})

test('updateReference-style edits pin classificationEdited in the store', async () => {
	const style = await store.create({ name: 'edit-test' })
	await uploadReferences(style.id, ['heroine'])
	const current = await store.get(style.id)
	const target = current.references[0]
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
	// Simulate a crash: write a style.json whose step is stuck in running.
	await store.update(style.id, (draft) => {
		draft.steps.classify = { state: 'running' }
	})
	// The in-memory mutation writes running to disk; the next read must settle
	// it back to pending (crash recovery, decisions 2026-11-20).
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

test('pickStyleReferences fills fewer than 4 same-gender sprite references with opposite-gender ones', () => {
	// Trial-style figure (gender only): same-gender first, then untagged,
	// then opposite-gender in library order, cut to 4.
	const trialPool = [
		styleRef('male-0', { tags: { gender: 'male' } }),
		styleRef('untagged'),
		styleRef('female-0', { tags: { gender: 'female' } }),
		styleRef('male-1', { tags: { gender: 'male' } }),
		styleRef('female-1', { tags: { gender: 'female' } }),
		styleRef('male-2', { tags: { gender: 'male' } }),
	]
	expect(
		pickStyleReferences(trialPool, 'sprite', { gender: 'female' }).map(
			(reference) => reference.id,
		),
	).toEqual(['female-0', 'female-1', 'untagged', 'male-0'])

	// With age present: gender outweighs age, mono/sample/scene are excluded,
	// and an age-matching opposite-gender entry ranks ahead of silent/conflicting ones.
	const agedPool = [
		styleRef('male-teen', { tags: { gender: 'male', age: 'teen' } }),
		styleRef('untagged'),
		styleRef('female-adult', { tags: { gender: 'female', age: 'adult' } }),
		styleRef('male-only', { tags: { gender: 'male' } }),
		styleRef('female-teen', { tags: { gender: 'female', age: 'teen' } }),
		styleRef('male-adult', { tags: { gender: 'male', age: 'adult' } }),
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

test('pickStyleReferences keeps library order when no reference matches any present facet or figure is omitted', () => {
	const pool = [
		styleRef('male-adult', { tags: { gender: 'male', age: 'adult' } }),
		styleRef('untagged'),
		styleRef('male-only', { tags: { gender: 'male' } }),
	]
	expect(
		pickStyleReferences(pool, 'sprite', {
			gender: 'female',
			age: 'elder',
		}).map((reference) => reference.id),
	).toEqual(['male-adult', 'untagged', 'male-only'])
	expect(
		pickStyleReferences(pool, 'sprite').map((reference) => reference.id),
	).toEqual(['male-adult', 'untagged', 'male-only'])
})

test('pickStyleReferences ranks an age-only figure matching-age first, untagged before conflicting-age', () => {
	const pool = [
		styleRef('adult', { tags: { age: 'adult' } }),
		styleRef('teen-0', { tags: { age: 'teen' } }),
		styleRef('teen-1', { tags: { age: 'teen' } }),
		styleRef('untagged'),
	]
	expect(
		pickStyleReferences(pool, 'sprite', { age: 'teen' }).map(
			(reference) => reference.id,
		),
	).toEqual(['teen-0', 'teen-1', 'untagged', 'adult'])
	// No reference matches the age: the sprite pool keeps library order.
	expect(
		pickStyleReferences(pool, 'sprite', { age: 'child' }).map(
			(reference) => reference.id,
		),
	).toEqual(['adult', 'teen-0', 'teen-1', 'untagged'])
})

test('pickStyleReferences keeps scene and cg selections in library order regardless of tags', () => {
	const pool = [
		styleRef('scene-0', { assetType: 'scene', tags: { gender: 'male' } }),
		styleRef('scene-1', { assetType: 'scene', tags: { gender: 'female' } }),
		styleRef('scene-2', { assetType: 'scene' }),
		styleRef('scene-3', { assetType: 'scene', tags: { gender: 'female' } }),
		styleRef('scene-4', { assetType: 'scene', tags: { gender: 'female' } }),
		styleRef('cg-0', { assetType: 'cg', tags: { gender: 'male' } }),
		styleRef('cg-1', { assetType: 'cg', tags: { gender: 'female' } }),
	]
	expect(
		pickStyleReferences(pool, 'scene', { gender: 'female', age: 'teen' }).map(
			(reference) => reference.id,
		),
	).toEqual(['scene-0', 'scene-1', 'scene-2', 'scene-3'])
	expect(
		pickStyleReferences(pool, 'cg', { gender: 'female', age: 'teen' }).map(
			(reference) => reference.id,
		),
	).toEqual(['cg-0', 'cg-1'])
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

test('classify marks assetType, tags and mono per image and persists per-image checkpoints', async () => {
	strictReplayEnv()
	const style = await store.create({ name: 'classify-test' })
	await uploadReferences(style.id, referenceKeys)
	await runClassify(stepContext(style.id, 'happy'))
	const current = await store.get(style.id)
	expect(current.steps.classify.state).toBe('done')
	const byUpload = current.references
	expect(byUpload).toHaveLength(4)
	const [heroine, hero, rival, ink] = byUpload
	expect(heroine.assetType).toBe('sprite')
	expect(heroine.color).toBe('color')
	expect(heroine.tags).toEqual({ gender: 'female', age: 'teen' })
	expect(hero.tags).toEqual({ gender: 'male', age: 'teen' })
	expect(rival.tags).toEqual({ gender: 'female', age: 'adult' })
	// 黑白线稿：colorMode mono — 不作画风参考，但条目保留在库里。
	expect(ink.color).toBe('mono')
	for (const reference of byUpload) expect(reference.classified).toBe(true)
})

test('describe writes the eight-item description without banned words after the scripted retry', async () => {
	strictReplayEnv()
	const style = await store.create({ name: 'describe-test' })
	await uploadReferences(style.id, referenceKeys)
	await runClassify(stepContext(style.id, 'failing'))
	await runDescribe(stepContext(style.id, 'failing'))
	const current = await store.get(style.id)
	expect(current.steps.describe.state).toBe('done')
	for (const title of [
		'线条',
		'上色',
		'阴影',
		'眼睛',
		'头发',
		'衣服',
		'整体',
		'不要什么',
	])
		expect(current.generatedDescription).toContain(`${title}：`)
	// The failing scenario's first answer carries 柔和; the deterministic
	// check must retry and the persisted text must be clean.
	for (const banned of [
		'低对比',
		'粉彩',
		'柔和',
		'半透明',
		'白皙',
		'淡雅',
		'清淡',
		'雾',
		'朦胧',
		'灰调',
		'奶白',
		'浅淡',
		'通透',
		'梦幻',
		'马卡龙',
	])
		expect(current.generatedDescription).not.toContain(banned)
})

test('user-edited classification is never overwritten when classify reruns', async () => {
	strictReplayEnv()
	const style = await store.create({ name: 'edited-test' })
	await uploadReferences(style.id, referenceKeys)
	await runClassify(stepContext(style.id, 'edited'))
	// User corrects the heroine classification: cg, male, mono.
	const heroineId = (await store.get(style.id)).references[0].id
	await store.update(style.id, (draft) => {
		const reference = draft.references.find((entry) => entry.id === heroineId)
		if (!reference) throw new Error('missing reference')
		reference.assetType = 'cg'
		reference.tags = { gender: 'male' }
		reference.color = 'mono'
		reference.classificationEdited = true
	})
	// Force a full rerun: reset the step and every classified flag.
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
	// The un-edited references are re-classified with the scripted verdicts.
	const hero = current.references[1]
	expect(hero.tags).toEqual({ gender: 'male', age: 'teen' })
	expect(current.steps.classify.state).toBe('done')
})

test('stopping classify mid-run keeps finished classifications; resume completes only the rest', async () => {
	strictReplayEnv()
	const style = await store.create({ name: 'resume-test' })
	await uploadReferences(style.id, referenceKeys)
	// First pass: abort the controller before the step starts, so nothing is
	// classified — the abort must surface as an interruption, not a failure.
	const controller = new AbortController()
	controller.abort()
	await expect(
		runClassify(stepContext(style.id, 'happy', { signal: controller.signal })),
	).rejects.toThrow()
	let current = await store.get(style.id)
	expect(current.steps.classify.state).not.toBe('done')
	expect(
		current.references.every((reference) => reference.classified !== true),
	).toBe(true)
	// Resume with a fresh signal: all four images classify and the step completes.
	await runClassify(stepContext(style.id, 'happy'))
	current = await store.get(style.id)
	expect(current.steps.classify.state).toBe('done')
	expect(
		current.references.every((reference) => reference.classified === true),
	).toBe(true)
	// A second resume with everything done performs no model work: the step
	// is already done and re-running classify over zero pending references
	// completes without touching classifications.
	const before = JSON.stringify(current.references)
	await runClassify(stepContext(style.id, 'happy'))
	const after = await store.get(style.id)
	expect(JSON.stringify(after.references)).toBe(before)
})

// --- Runner orchestration (cassette-backed, real startAnalysis chain) ------
// These tests exercise startAnalysis/stopAnalysis/resumeAnalysis through the
// real runner. Vision text calls replay the committed cassette in strict
// mode; image calls dispatch through strictImageFetch — every generation
// must match a row the author recorded for the runner-full scenario, so an
// uncasseted render (wrong prompt, wrong references, wrong count) fails
// closed instead of passing silently.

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
		// render 是按 signal 造句柄的工厂（生产里 signal 直达 imageRenderer）。
		// 测试句柄模拟生产信号语义：句柄绑定 signal，在飞请求被 abort 时
		// 返回 {error:{code:'cancelled'}}；用量只在真正出图（'bytes'）时记，
		// 失败/取消不记——与 commands.ts 的 render 工厂一致。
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

/** Distinct (step, state) transitions in publish order, duplicates collapsed. */
function transitions(progress: ProgressEvent[]): string[] {
	const order: string[] = []
	for (const event of progress) {
		const key = `${event.step}:${event.state}`
		if (order[order.length - 1] !== key) order.push(key)
	}
	return order
}

async function uploadRunnerReferences(styleId: string): Promise<StyleRecord> {
	return uploadReferences(styleId, runnerReferenceKeys)
}

test('runner runs the four steps in order with per-step persistence', async () => {
	strictReplayEnv()
	const style = await store.create({ name: 'runner-order' })
	await uploadRunnerReferences(style.id)
	const harness = runnerHarness()
	await startAnalysis(harness.deps, style.id)

	const current = await store.get(style.id)
	for (const step of ['classify', 'describe', 'samples', 'trial'] as const)
		expect(current.steps[step].state).toBe('done')
	// 步序：classify → describe → samples → trial，running/done 成对按序出现。
	const order = transitions(harness.progress)
	const stepOrder = ['classify', 'describe', 'samples', 'trial']
	const positions = stepOrder.map((step) => order.indexOf(`${step}:running`))
	expect(positions.every((position) => position >= 0)).toBe(true)
	expect([...positions].sort((a, b) => a - b)).toEqual(positions)
	for (const step of stepOrder) {
		expect(order).toContain(`${step}:done`)
		expect(order.indexOf(`${step}:done`)).toBeGreaterThan(
			order.indexOf(`${step}:running`),
		)
	}
	// 产物落盘：8 张原图分类完毕（ink 黑白）、生成描述非空、
	// 10 张样本（3 性别档×2 + 场景 2 + CG 2）+ 1 版试画（一男一女）。
	expect(
		current.references.filter((r) => r.origin === 'original'),
	).toHaveLength(8)
	expect(current.generatedDescription).toContain('线条：')
	const samples = current.references.filter((r) => r.origin === 'sample')
	expect(samples).toHaveLength(10)
	expect(
		samples.filter(
			(r) => r.assetType === 'sprite' && r.tags?.gender === 'female',
		),
	).toHaveLength(3)
	expect(
		samples.filter(
			(r) => r.assetType === 'sprite' && r.tags?.gender === 'male',
		),
	).toHaveLength(3)
	expect(samples.filter((r) => r.assetType === 'scene')).toHaveLength(2)
	expect(samples.filter((r) => r.assetType === 'cg')).toHaveLength(2)
	for (const sample of samples) expect(sample.sampleStatus).toBe('pending')
	expect(current.trials).toHaveLength(1)
	expect(current.trials[0].version).toBe(1)
	// 渲染调用计数：样本 10 + 试画 2，每张恰好一次；每次成功出图一行
	// 图片用量（12 行），classify/describe 的文本模型调用也记了文本用量。
	expect(harness.calls).toHaveLength(12)
	expect(harness.usage.image).toHaveLength(12)
	expect(harness.usage.text.length).toBeGreaterThan(0)
	// 四步全 done、样本尚未确认：状态已经是 review（待确认）——样本确认
	// 只是 confirmTrial 入库的前置，不再是 review 状态的门（D-01）。
	expect(current.status).toBe('review')
	await store.update(style.id, (draft) => {
		for (const reference of draft.references)
			if (reference.origin === 'sample') reference.sampleStatus = 'confirmed'
	})
	// 确认样本只是数据变化；这里直接验证导出接口读到的是确认后的样本集。
	const exported = exportStyleForWork(await store.get(style.id), stylesDir)
	expect(exported.references.length).toBe(10)
	expect(
		exported.references.every((reference) => reference.origin === 'sample'),
	).toBe(true)
})

test('runner stop mid-samples then resume replays only unfinished steps', async () => {
	strictReplayEnv()
	const style = await store.create({ name: 'runner-stop' })
	await uploadRunnerReferences(style.id)
	// 确定性「在飞」停顿：第二张样本渲染（调用 1）进栅栏后通知测试、
	// 之后停在生成中——第一张样本此时已落盘，stopAnalysis 在第二张图
	// 真正在飞时落下。signal 直达渲染句柄，abort 一落在飞的生成即按
	// 取消收尾（{error:{code:'cancelled'}}，与生产 imageRenderer 同
	// 形状）——stop 不需要等生成跑完。测试在 abort 之后释放栅栏，
	// 但取消已经竞速胜出，完成的字节不存在，重跑要补画这一张。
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
	// 中断的样本步落回 pending（不是 failed），试画没跑；第一张样本
	// 已落盘保留；在飞的第二张被 signal 中断取消，没有字节可落盘——
	// 取消不是失败，中断优先；已完成的付费生成（若中断前已画完）则会
	// 先落盘再响应中断，重跑只补真正缺的槽位。
	expect(current.steps.samples.state).toBe('pending')
	expect(current.steps.trial.state).toBe('pending')
	const samplesAfterStop = current.references.filter(
		(reference) => reference.origin === 'sample',
	).length
	expect(samplesAfterStop).toBe(1)
	expect(harness.calls.length).toBe(2)
	// 取消的渲染不出图，不产生图片用量行。
	expect(harness.usage.image).toHaveLength(1)
	const progressAfterStop = harness.progress.length

	// 继续：classify/describe 不 rerun——它们的 running 事件不再出现；
	// 渲染调用补剩下 9 个样本槽位与两张试画，已落盘的第一张不重画，
	// 被中断取消的第二张重画。
	await resumeAnalysis(harness.deps, style.id)
	current = await store.get(style.id)
	for (const step of ['classify', 'describe', 'samples', 'trial'] as const)
		expect(current.steps[step].state).toBe('done')
	const resumed = harness.progress.slice(progressAfterStop)
	expect(
		resumed.some(
			(event) => event.step === 'classify' && event.state === 'running',
		),
	).toBe(false)
	expect(
		resumed.some(
			(event) => event.step === 'describe' && event.state === 'running',
		),
	).toBe(false)
	expect(
		current.references.filter((reference) => reference.origin === 'sample'),
	).toHaveLength(10)
	// 补跑渲染数恰好 = 9 张样本 + 2 张试画（第一张槽位跳过）。
	expect(harness.calls.length - 2).toBe(11)
	expect(current.trials).toHaveLength(1)
})

test('runner stop after a completed render persists the paid image instead of discarding it', async () => {
	strictReplayEnv()
	const style = await store.create({ name: 'runner-stop-persist' })
	await uploadRunnerReferences(style.id)
	// 与上一个测试对称的另一支：栅栏先释放——在飞的第二张样本生成
	// 完成、字节返回——然后 stop 才落下。已完成的付费生成先落盘
	// （写文件 + 样本条目）再响应中断：两张样本都在库，重跑不重复
	// 烧这一张的钱。
	const gate = Promise.withResolvers<void>()
	const gateEntered = Promise.withResolvers<void>()
	const harness = runnerHarness({
		holdAt: 1,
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
	// 中断时第二张已生成完：两张样本都落盘保留——取消优先只打在
	// 「还没画完」的生成上，画完的付费字节不丢。
	expect(
		current.references.filter((reference) => reference.origin === 'sample'),
	).toHaveLength(2)
	expect(harness.calls.length).toBe(2)
	// 两张都是成功出图：两行图片用量。
	expect(harness.usage.image).toHaveLength(2)

	// 继续：只补 8 个样本槽位 + 2 张试画——完成并落盘的第二张不重画。
	await resumeAnalysis(harness.deps, style.id)
	current = await store.get(style.id)
	for (const step of ['classify', 'describe', 'samples', 'trial'] as const)
		expect(current.steps[step].state).toBe('done')
	expect(
		current.references.filter((reference) => reference.origin === 'sample'),
	).toHaveLength(10)
	expect(harness.calls.length - 2).toBe(10)
	expect(current.trials).toHaveLength(1)
})

test('runner samples pick user-edited classification and skip mono images', async () => {
	strictReplayEnv()
	const style = await store.create({ name: 'runner-picking' })
	await uploadRunnerReferences(style.id)
	// 创作者在分析前改分类：heroine 改成黑白 CG——重跑 classify 不覆盖
	// （classificationEdited），且黑白图永不作画风参考。
	await store.update(style.id, (draft) => {
		const heroine = draft.references[0]
		heroine.assetType = 'cg'
		heroine.tags = { gender: 'female', age: 'adult' }
		heroine.color = 'mono'
		heroine.classificationEdited = true
	})
	const harness = runnerHarness({ scenario: 'runner-edited' })
	await startAnalysis(harness.deps, style.id)
	expect((await store.get(style.id)).steps.trial.state).toBe('done')

	const inkHash = await referenceHash('ink')
	const heroineHash = await referenceHash('heroine')
	const heroHash = await referenceHash('hero')
	const rivalHash = await referenceHash('rival')
	// 黑白（ink 原分类、heroine 用户改黑白）从未进入任何渲染的参考图。
	for (const call of harness.calls) {
		const refHashes = call.refs.map((ref) => sha256(ref))
		expect(refHashes).not.toContain(inkHash)
		expect(refHashes).not.toContain(heroineHash)
	}
	// 同性别立绘不足 4 张时用异性立绘补满，同性别排在前面：女性立绘样本
	// 与女性试画是 [rival, hero]，男性立绘样本与男性试画是 [hero, rival]。
	const spriteCalls = harness.calls.filter(
		(call) => call.transparent && call.size.height > call.size.width,
	)
	expect(spriteCalls).toHaveLength(8)
	for (const index of [0, 1, 2, 6]) {
		expect(spriteCalls[index].refs.map((ref) => sha256(ref))).toEqual([
			rivalHash,
			heroHash,
		])
	}
	for (const index of [3, 4, 5, 7]) {
		expect(spriteCalls[index].refs.map((ref) => sha256(ref))).toEqual([
			heroHash,
			rivalHash,
		])
	}
	// 样本只从原图生成：所有渲染参考图字节都能对回原图，样本 webp
	// 字节永不出现在参考里。
	const originalHashes = new Set(
		await Promise.all(
			[
				'heroine',
				'hero',
				'rival',
				'ink',
				'classroom',
				'park',
				'festival',
				'rooftop',
			].map(referenceHash),
		),
	)
	for (const call of harness.calls)
		for (const ref of call.refs)
			expect(originalHashes.has(sha256(ref))).toBe(true)
})

test('runner step failure marks needs_attention and keeps finished work; resume replays only the failed step', async () => {
	strictReplayEnv()
	const style = await store.create({ name: 'runner-failure' })
	await uploadRunnerReferences(style.id)
	// 第一次样本渲染即失败（脚本化网络错误结果，与真实 imageRenderer
	// 的错误返回同形状）——samples 步 failed，trial 不跑。
	const harness = runnerHarness({ failOn: [0] })
	await startAnalysis(harness.deps, style.id)

	let current = await store.get(style.id)
	expect(current.steps.classify.state).toBe('done')
	expect(current.steps.describe.state).toBe('done')
	expect(current.steps.samples.state).toBe('failed')
	expect(current.steps.samples.error).toBeTruthy()
	expect(current.steps.trial.state).toBe('pending')
	expect(current.status).toBe('needs_attention')
	// 已完成步的产物保留：分类、描述、原图列表原样在库。
	expect(current.generatedDescription).toContain('线条：')
	expect(
		current.references.filter((reference) => reference.origin === 'original'),
	).toHaveLength(8)
	// 失败的渲染没有出图，不记图片用量行——失败不收费是诚实的统计。
	expect(harness.usage.image).toHaveLength(0)
	// 失败归零（命令层 startAnalysis 的语义）后重跑：只补 samples/trial，
	// classify/describe 不出 running 事件；渲染从第一张样本重新开始。
	await store.update(style.id, (draft) => {
		draft.steps.samples = { state: 'pending' }
	})
	const secondHarness = runnerHarness()
	await resumeAnalysis(secondHarness.deps, style.id)
	current = await store.get(style.id)
	for (const step of ['classify', 'describe', 'samples', 'trial'] as const)
		expect(current.steps[step].state).toBe('done')
	const resumed = secondHarness.progress
	expect(
		resumed.some(
			(event) => event.step === 'classify' && event.state === 'running',
		),
	).toBe(false)
	expect(
		resumed.some(
			(event) => event.step === 'describe' && event.state === 'running',
		),
	).toBe(false)
	expect(secondHarness.calls).toHaveLength(12)
	expect(current.status).not.toBe('needs_attention')
	// 第一次 run 的失败渲染没有写入任何样本条目。
	expect(
		current.references.filter((reference) => reference.origin === 'sample'),
	).toHaveLength(10)
})

test('runner pipeline failure: step.error is the short Chinese summary and step.details carry the structured rows without internal paths (D-06 end-to-end)', async () => {
	strictReplayEnv()
	const style = await store.create({ name: 'runner-failure-details' })
	await uploadRunnerReferences(style.id)
	// 第一张样本渲染失败（脚本化错误结果与真实 imageRenderer 同形状）——
	// samples 步 failed。界面横幅只读 step.error：必须是简短中文摘要，
	// 不带 originals/ 内部路径、不带底层原文；Details 折叠读 step.details：
	// 出图单元按中文单元名（unit）指代，同样没有内部路径。
	const harness = runnerHarness({ failOn: [0] })
	await startAnalysis(harness.deps, style.id)

	const current = await store.get(style.id)
	const failed = current.steps.samples
	expect(failed.state).toBe('failed')
	expect(failed.error).toBeTruthy()
	expect(failed.error).not.toContain('originals/')
	expect(failed.error).not.toMatch(/\.png|\.webp/)
	// 摘要是创作者可读的中文一句（样本步按单元名指代，如「生成样本
	// 「立绘·女性·深发色（沈梧）」失败…」），不含底层网络错误原文。
	expect(failed.error).toContain('失败')
	expect(failed.error).toContain('重试')
	const details = failed.details
	expect(details?.length).toBeGreaterThan(0)
	for (const detail of details ?? []) {
		expect(detail.unit).toBeTruthy()
		expect(detail.unit).toMatch(/^样本·/)
		expect(detail.message).not.toContain('originals/')
	}
	// 失败步落盘后 failed 进度事件的 detail 与 step.error 同文——
	// 事件流进不了界面的 Details 折叠，绝不能泄漏内部路径。
	const failedEvent = harness.progress.find(
		(event) => event.step === 'samples' && event.state === 'failed',
	)
	expect(failedEvent?.detail).toBe(failed.error)
	expect(failedEvent?.detail).not.toContain('originals/')
})

test('redrawTrial is accepted while the style waits in review (D-01: 待确认态可改描述重画)', async () => {
	strictReplayEnv()
	const style = await store.create({ name: 'redraw-in-review' })
	await uploadRunnerReferences(style.id)
	const harness = runnerHarness()
	await startAnalysis(harness.deps, style.id)
	const current = await store.get(style.id)
	expect(current.status).toBe('review')
	// review（待确认）态的 redrawTrial 必须被接受：试画版本 +1，
	// 状态保持 review——确认入库的门槛是样本确认，重画不是状态迁移。
	const versionBefore = current.trials.at(-1)?.version ?? 0
	const calls: RenderCall[] = []
	const controller = new AbortController()
	await redrawTrial({
		styleId: style.id,
		store,
		signal: controller.signal,
		vision: visionFor('runner-full'),
		render: renderFor({
			calls,
			fetch: strictImageFetch(),
			signal: controller.signal,
		}),
		progress: () => {},
		recordUsage: { text() {}, image() {} },
	})
	const redrawn = await store.get(style.id)
	expect(redrawn.trials.at(-1)?.version).toBe(versionBefore + 1)
	expect(redrawn.status).toBe('review')
	// 重画只画试画两张（一男一女），不碰样本与分类。
	expect(calls).toHaveLength(2)
})

test('runner stop after both trial files written but before the record: resume reuses the files without redrawing', async () => {
	strictReplayEnv()
	const style = await store.create({ name: 'runner-trial-orphan' })
	await uploadRunnerReferences(style.id)
	// 中断落在试画版本检查点的缝隙里：第二张试画（调用 11 = 10 张样本
	// 之后的男性试画高岩）在飞进栅栏，测试释放栅栏让生成完成、随即同步
	// stop——abort 在字节写盘之前注册，但 drawTrial 在渲染完成后到文件
	// 写盘之间不查中断（已付费的生成先落盘是设计），两张 v1 文件都写到
	// 盘上，而写后 throwIfAborted 在 trials 记录落库之前浮出：文件孤儿、
	// 记录缺失，正是「重跑只补记录不重画」要接住的现场。栅栏释放先于
	// abort 进微任务队列，竞速结果确定是生成完成而非取消。
	const gate = Promise.withResolvers<void>()
	const gateEntered = Promise.withResolvers<void>()
	const harness = runnerHarness({
		holdAt: 11,
		onHoldEntered: () => gateEntered.resolve(),
		holdRelease: gate.promise,
	})

	const firstRun = startAnalysis(harness.deps, style.id)
	await gateEntered.promise
	gate.resolve()
	stopAnalysis(style.id)
	await firstRun

	let current = await store.get(style.id)
	// 中断的试画步落回 pending；trials 记录没有写成；10 张样本全保留。
	expect(current.steps.samples.state).toBe('done')
	expect(current.steps.trial.state).toBe('pending')
	expect(current.trials).toHaveLength(0)
	expect(harness.calls).toHaveLength(12)
	// 但两张 v1 试画文件都已在盘上——中断写在记录之前的缝隙产物。
	await access(join(stylesDir, style.id, 'trials/v1-female.webp'))
	await access(join(stylesDir, style.id, 'trials/v1-male.webp'))

	// 继续：试画重跑发现候选版本 v1 的两张文件都在盘上而记录缺失，
	// 直接补写记录复用文件——零次新渲染（不重画已付费的两张图）。
	const callsBeforeResume = harness.calls.length
	await resumeAnalysis(harness.deps, style.id)
	current = await store.get(style.id)
	expect(harness.calls).toHaveLength(callsBeforeResume)
	expect(current.steps.trial.state).toBe('done')
	expect(current.trials).toHaveLength(1)
	expect(current.trials[0].version).toBe(1)
	expect(current.trials[0].male).toBe('trials/v1-male.webp')
	expect(current.trials[0].female).toBe('trials/v1-female.webp')
	// 没有新渲染就没有新图片用量行：两张图只算一次钱。
	expect(harness.usage.image).toHaveLength(12)
})

test('deriveStyleStatus: four steps done without confirmed samples is review (D-01)', async () => {
	const style = await store.create({ name: 'derive-review' })
	await uploadReferences(style.id, ['heroine'])
	// samples 模式、四步全 done、样本待确认（无 confirmed）：状态必须是
	// review——样本确认只是 confirmTrial 入库的前置，不再是状态的门。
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
	// originals 模式同样四步全 done → review。
	await store.update(style.id, (draft) => {
		draft.referenceMode = 'originals'
	})
	expect(deriveStyleStatus(await store.get(style.id))).toBe('review')
	// 任一步 failed → needs_attention；步没跑完 → analyzing。
	await store.update(style.id, (draft) => {
		draft.steps.samples = { state: 'failed', error: 'x' }
	})
	expect(deriveStyleStatus(await store.get(style.id))).toBe('needs_attention')
	await store.update(style.id, (draft) => {
		draft.steps.samples = { state: 'pending' }
		draft.steps.trial = { state: 'running' }
	})
	expect(deriveStyleStatus(await store.get(style.id))).toBe('analyzing')
	// ready 粘性：四步全 done 且已入库的画风保持 ready。
	await store.update(style.id, (draft) => {
		for (const step of Object.values(draft.steps)) step.state = 'done'
		draft.status = 'ready'
	})
	expect(deriveStyleStatus(await store.get(style.id))).toBe('ready')
})

test('runner converges a legacy all-done analyzing style to review without rerunning anything', async () => {
	strictReplayEnv()
	const style = await store.create({ name: 'runner-converge' })
	await uploadRunnerReferences(style.id)
	const harness = runnerHarness()
	await startAnalysis(harness.deps, style.id)
	let current = await store.get(style.id)
	expect(current.status).toBe('review')
	// 模拟规则调整前落盘的旧状态：四步全 done 但状态停在 analyzing。
	// 再次 startAnalysis 一步也不重跑（零次新渲染），但派生状态必须先
	// 收敛到 review——否则没有任何写操作的 run 会把 analyzing 永远留下。
	await store.update(style.id, (draft) => {
		draft.status = 'analyzing'
	})
	const callsBefore = harness.calls.length
	await startAnalysis(harness.deps, style.id)
	current = await store.get(style.id)
	expect(current.status).toBe('review')
	expect(harness.calls).toHaveLength(callsBefore)
})

test('runClassify failure error is a short Chinese summary without internal paths; details are structured (D-06)', async () => {
	strictReplayEnv()
	const style = await store.create({ name: 'classify-failure' })
	await uploadReferences(style.id, referenceKeys)
	// 用不存在 cassette 的 scenario 跑：strict replay 对每张图的请求都
	// fail closed（Missing strict replay cassette，英文底层错误原文），
	// 四张图全部失败。runClassify 必须把每张的原文收进结构化 details
	// （按 1-based 序号 + referenceId 指代），抛出的 message 只是简短
	// 中文摘要——不带 originals/ 内部路径、不带底层原文。
	let thrown: unknown
	try {
		await runClassify(stepContext(style.id, 'missing-cassette-scenario'))
	} catch (error) {
		thrown = error
	}
	expect(thrown).toBeInstanceOf(Error)
	const message = (thrown as Error).message
	// 简短中文摘要形状：「N / total 张参考图分类失败」。
	expect(message).toMatch(/^\d+ \/ \d+ 张参考图分类失败/)
	expect(message).toContain(`${referenceKeys.length} / ${referenceKeys.length}`)
	// 不含内部存储路径与底层 replay/provider 原文。
	expect(message).not.toContain('originals/')
	expect(message).not.toContain('Missing strict replay cassette')
	// 结构化 details：每张失败参考图一条，按 1-based 序号 + referenceId
	// 指代，底层原文只留在这里供界面 Details 折叠展示。
	const { stepFailureDetails } = await import(
		'../../packages/creator/src/style-library/types'
	)
	const details = stepFailureDetails(thrown)
	expect(details).toBeDefined()
	expect(details?.length).toBe(referenceKeys.length)
	for (const detail of details ?? []) {
		expect(detail.index).toBeGreaterThanOrEqual(1)
		expect(detail.referenceId).toBeTruthy()
		expect(typeof detail.message).toBe('string')
		expect(detail.message).not.toContain('originals/')
	}
	// 序号覆盖上传顺序的 1..N 且互不重复。
	expect(
		[...(details ?? [])].map((detail) => detail.index).sort((a, b) => a - b),
	).toEqual(referenceKeys.map((_, position) => position + 1))
	// referenceId 都是真实条目 id。
	const ids = new Set(
		(await store.get(style.id)).references.map((reference) => reference.id),
	)
	for (const detail of details ?? [])
		expect(ids.has(detail.referenceId ?? '')).toBe(true)
})

test('stepFailureSummary surfaces the Chinese message of plain-object contract errors (D-06 rework)', () => {
	// 契约错误是普通对象不是 Error 实例（renderUnavailable、confirmTrial
	// 前置、store 的 not_found 都是这个形状）：String() 只会得到
	// "[object Object]"。摘要必须取其 message——这才是创作者在界面上
	// 看到的中文失败原因。
	expect(
		stepFailureSummary({
			code: 'invalid_config',
			message: '图片模型没有配置，先在设置里填好图片模型的地址和模型名',
		}),
	).toBe('图片模型没有配置，先在设置里填好图片模型的地址和模型名')
	// Error 实例走 message；message 非字符串/缺失时兜底 String()。
	expect(stepFailureSummary(new Error('boom'))).toBe('boom')
	expect(stepFailureSummary({ code: 'internal' })).not.toBe('')
	expect(stepFailureSummary('plain string')).toBe('plain string')
})

// --- confirmTrial 入库前置守卫（commands.ts，契约 §3）--------------------

function commandHarness() {
	// 真 registry + 真 store 的命令层接线：confirmTrial 的前置守卫只在
	// 命令实现里，不走 registry 就测不到。config/publish/strictReplayOptions
	// 是守卫路径不碰的依赖，按最素形状给出（confirmTrial 同步抛在
	// updateAndPublish 的 mutate 里，视觉/图片模型工厂根本不会被调用）。
	const registry = createRegistry()
	registerStyleLibraryCommands(registry, {
		dataDir: directory,
		config: createConfigStore(directory, createTestCipher(), true),
		publish: () => {},
		strictReplayOptions: () => undefined,
	})
	const signal = new AbortController().signal
	return {
		run: (name: 'styleLibrary.confirmTrial', input: { styleId: string }) =>
			registry.run(name, input, signal),
	}
}

async function confirmTrialError(styleId: string): Promise<{
	code?: string
	message?: string
}> {
	const harness = commandHarness()
	try {
		await harness.run('styleLibrary.confirmTrial', { styleId })
		throw new Error('confirmTrial unexpectedly succeeded')
	} catch (error) {
		return error as { code?: string; message?: string }
	}
}

test('confirmTrial rejects when not all four steps are done', async () => {
	const style = await store.create({ name: 'confirm-steps' })
	await uploadReferences(style.id, ['heroine'])
	// 默认四步全 pending → invalid_state「分析还没有跑完」。
	const pending = await confirmTrialError(style.id)
	expect(pending.code).toBe('invalid_state')
	expect(pending.message).toContain('分析还没有跑完')
	// 差一步没跑完同样拒绝（trial 还停在 pending）。
	await store.update(style.id, (draft) => {
		draft.steps.classify = { state: 'done' }
		draft.steps.describe = { state: 'done' }
		draft.steps.samples = { state: 'done' }
	})
	const partial = await confirmTrialError(style.id)
	expect(partial.code).toBe('invalid_state')
	expect(partial.message).toContain('分析还没有跑完')
})

test('confirmTrial in samples mode rejects without a confirmed sample', async () => {
	const style = await store.create({ name: 'confirm-samples' })
	await uploadReferences(style.id, ['heroine'])
	// 四步全 done、samples 模式、只有 pending 样本（一张 confirmed 都没有）
	// → invalid_state「还没有确认任何样本」。样本确认是入库门槛，
	// 不再是 review 状态的门（D-01），但门槛本身必须还在。
	await store.update(style.id, (draft) => {
		for (const step of Object.values(draft.steps)) step.state = 'done'
		draft.references.push({
			id: 'sample-unconfirmed',
			file: 'samples/sample-unconfirmed.webp',
			assetType: 'sprite',
			color: 'color',
			origin: 'sample',
			classificationEdited: false,
			sampleStatus: 'pending',
		})
	})
	const rejected = await confirmTrialError(style.id)
	expect(rejected.code).toBe('invalid_state')
	expect(rejected.message).toContain('还没有确认任何样本')
	// 确认一张样本后门槛放行：version +1、status ready。
	await store.update(style.id, (draft) => {
		const sample = draft.references.find(
			(reference) => reference.origin === 'sample',
		)
		if (sample) sample.sampleStatus = 'confirmed'
	})
	const confirmed = (await commandHarness().run('styleLibrary.confirmTrial', {
		styleId: style.id,
	})) as StyleRecord
	expect(confirmed.status).toBe('ready')
	expect(confirmed.version).toBe(1)
})

test('confirmTrial in originals mode rejects without a confirmed sample and succeeds once one is confirmed', async () => {
	const style = await store.create({ name: 'confirm-originals' })
	await uploadReferences(style.id, ['heroine'])
	// originals 模式导出作品包不带原图，同样需要至少一张已确认样本才能入库。
	await store.update(style.id, (draft) => {
		draft.referenceMode = 'originals'
		for (const step of Object.values(draft.steps)) step.state = 'done'
	})
	const noSample = await confirmTrialError(style.id)
	expect(noSample.code).toBe('invalid_state')
	expect(noSample.message).toContain('还没有确认任何样本')

	// 仅有 pending 样本时同样拒绝，与 samples 模式同一道门槛。
	await store.update(style.id, (draft) => {
		draft.references.push({
			id: 'sample-unconfirmed',
			file: 'samples/sample-unconfirmed.webp',
			assetType: 'sprite',
			color: 'color',
			origin: 'sample',
			classificationEdited: false,
			sampleStatus: 'pending',
		})
	})
	const pendingOnly = await confirmTrialError(style.id)
	expect(pendingOnly.code).toBe('invalid_state')
	expect(pendingOnly.message).toContain('还没有确认任何样本')

	// 确认一张样本后放行：version +1、status ready。
	await store.update(style.id, (draft) => {
		const sample = draft.references.find(
			(reference) => reference.origin === 'sample',
		)
		if (sample) sample.sampleStatus = 'confirmed'
	})
	const result = (await commandHarness().run('styleLibrary.confirmTrial', {
		styleId: style.id,
	})) as StyleRecord
	expect(result.status).toBe('ready')
	expect(result.version).toBe(1)
	// 盘上落库的也是 ready（updateAndPublish 的写经真 store 原子落盘）。
	const persisted = await store.get(style.id)
	expect(persisted.status).toBe('ready')
	expect(persisted.version).toBe(1)
})

// --- confirmTrial 门槛错误跨 IPC 边界（M2 rework）------------------------
// 复核实证：invalid_state 曾是未在册码，传输边界 creatorCommandError 把它
// 抹成 {code:'internal', message:'创作端命令失败'}，可操作的中文指引全丢。
// stateErrorCodes 在册后，两道门槛的 {code, message} 必须原样穿过边界。

test('confirmTrial gate errors survive the IPC boundary with message verbatim', async () => {
	// 门槛一：四步未跑完。
	const unfinished = await store.create({ name: 'boundary-steps' })
	await uploadReferences(unfinished.id, ['heroine'])
	const pendingError = await confirmTrialError(unfinished.id)
	const pendingWire = creatorCommandError(pendingError)
	expect(pendingWire.code).toBe('invalid_state')
	expect(pendingWire.code).not.toBe('internal')
	expect(pendingWire.message).toBe('分析还没有跑完，等四步全部完成后再确认入库')

	// 门槛二：samples 模式无已确认样本。
	const unsampled = await store.create({ name: 'boundary-samples' })
	await uploadReferences(unsampled.id, ['heroine'])
	await store.update(unsampled.id, (draft) => {
		for (const step of Object.values(draft.steps)) step.state = 'done'
		draft.references.push({
			id: 'sample-unconfirmed',
			file: 'samples/sample-unconfirmed.webp',
			assetType: 'sprite',
			color: 'color',
			origin: 'sample',
			classificationEdited: false,
			sampleStatus: 'pending',
		})
	})
	const sampleError = await confirmTrialError(unsampled.id)
	const sampleWire = creatorCommandError(sampleError)
	expect(sampleWire.code).toBe('invalid_state')
	expect(sampleWire.code).not.toBe('internal')
	expect(sampleWire.message).toBe(
		'还没有确认任何样本，先在样本区挑出要保留的样本再确认入库',
	)

	// originals 模式无已确认样本同样走同一门槛与在册码。
	const unsampledOriginals = await store.create({
		name: 'boundary-originals',
	})
	await uploadReferences(unsampledOriginals.id, ['heroine'])
	await store.update(unsampledOriginals.id, (draft) => {
		draft.referenceMode = 'originals'
		for (const step of Object.values(draft.steps)) step.state = 'done'
	})
	const originalsError = await confirmTrialError(unsampledOriginals.id)
	const originalsWire = creatorCommandError(originalsError)
	expect(originalsWire.code).toBe('invalid_state')
	expect(originalsWire.code).not.toBe('internal')
	expect(originalsWire.message).toBe(
		'还没有确认任何样本，先在样本区挑出要保留的样本再确认入库',
	)

	// 视觉工作台门禁码同样在册（同一批修入 stateErrorCodes）：不被抹成
	// internal，中文指引原样穿过。
	for (const gate of [
		{ code: 'visual_style_not_final', message: '画风定稿后才能定稿角色' },
		{ code: 'visual_busy', message: '另一批出图还在跑' },
	]) {
		const wire = creatorCommandError(gate)
		expect(wire.code).toBe(gate.code)
		expect(wire.code).not.toBe('internal')
		expect(wire.message).toBe(gate.message)
	}

	// 对照：真正不认识的普通对象仍被抹成 internal（边界行为没有放宽——
	// 只有在册码才能带原文穿过）。
	const unknown = creatorCommandError({
		code: 'totally_unregistered',
		message: 'x',
	})
	expect(unknown.code).toBe('internal')
})

// --- Audit regression tests --------------------------------------------------

test('stopAnalysis immediately followed by startAnalysis starts a fresh run instead of returning the aborted one', async () => {
	strictReplayEnv()
	const style = await store.create({ name: 'stop-start-race' })
	await uploadReferences(style.id, ['heroine'])
	await store.update(style.id, (draft) => {
		draft.steps.classify = { state: 'done' }
		draft.steps.describe = { state: 'done' }
		draft.generatedDescription = '线条：细线'
	})
	const gate = Promise.withResolvers<void>()
	const gateEntered = Promise.withResolvers<void>()
	const firstHarness = runnerHarness({
		holdAt: 0,
		onHoldEntered: () => gateEntered.resolve(),
		holdRelease: gate.promise,
	})
	const firstRun = startAnalysis(firstHarness.deps, style.id)
	await gateEntered.promise
	stopAnalysis(style.id)
	const secondHarness = runnerHarness({ failOn: [0] })
	const secondRun = startAnalysis(secondHarness.deps, style.id)
	gate.resolve()
	await Promise.all([firstRun, secondRun])
	expect(secondHarness.calls).toHaveLength(1)
})

test('addReference on a missing styleId rejects without creating orphan directories', async () => {
	await expect(
		store.addReference('nonexistent-style', {
			fileName: 'x.png',
			bytes: new Uint8Array([1, 2, 3]),
		}),
	).rejects.toMatchObject({ code: 'not_found' })
	await expect(
		access(join(stylesDir, 'nonexistent-style')),
	).rejects.toMatchObject({ code: 'ENOENT' })
})

test('uploadReference, deleteReference, confirmSamples, rename and updateDescription maintain consistent step states', async () => {
	const registry = createRegistry()
	registerStyleLibraryCommands(registry, {
		dataDir: directory,
		config: createConfigStore(directory, createTestCipher(), true),
		publish: () => {},
		strictReplayOptions: () => undefined,
	})
	const signal = new AbortController().signal
	const style = (await registry.run(
		'styleLibrary.create',
		{ name: '  原始画风  ' },
		signal,
	)) as StyleRecord
	expect(style.name).toBe('原始画风')

	const renamed = (await registry.run(
		'styleLibrary.rename',
		{ styleId: style.id, name: '  新画风  ' },
		signal,
	)) as StyleRecord
	expect(renamed.name).toBe('新画风')

	await expect(
		registry.run(
			'styleLibrary.rename',
			{ styleId: style.id, name: '   ' },
			signal,
		),
	).rejects.toMatchObject({ code: 'invalid_state' })

	// Upload a reference when all four steps are done and ready: steps reset to pending, status becomes analyzing.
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

	// Deleting a reference clears stale classify failure.
	const uploadedRef = afterUpload.references.find(
		(reference) => reference.origin === 'original',
	)
	if (!uploadedRef) throw new Error('expected uploaded original')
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
	expect(afterDelete.status).toBe('analyzing')

	// Discarding all samples resets samples step to pending so the style is not deadlocked.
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

	// updateDescription updates generatedDescription independently when userDescription is omitted.
	const afterDesc = (await registry.run(
		'styleLibrary.updateDescription',
		{ styleId: style.id, generatedDescription: '线条：更新后' },
		signal,
	)) as StyleRecord
	expect(afterDesc.generatedDescription).toBe('线条：更新后')

	// redrawTrial rejects when upstream steps are not done.
	await expect(
		registry.run('styleLibrary.redrawTrial', { styleId: style.id }, signal),
	).rejects.toMatchObject({ code: 'invalid_state' })
})

test('styleLibrary.list overlays the active in-process running step on top of settled disk state', async () => {
	const registry = createRegistry()
	const config = createConfigStore(directory, createTestCipher(), true)
	registerStyleLibraryCommands(registry, {
		dataDir: directory,
		config,
		publish: () => {},
		strictReplayOptions: () => undefined,
	})
	const signal = new AbortController().signal
	const style = (await registry.run(
		'styleLibrary.create',
		{ name: 'live-overlay' },
		signal,
	)) as StyleRecord
	await uploadReferences(style.id, ['heroine'])
	await store.update(style.id, (draft) => {
		draft.steps.classify = { state: 'done' }
		draft.steps.describe = { state: 'done' }
		draft.steps.samples = { state: 'done' }
		draft.generatedDescription = '线条：细线'
	})
	const gate = Promise.withResolvers<void>()
	const entered = Promise.withResolvers<void>()
	vi.stubGlobal('fetch', async () => {
		entered.resolve()
		await gate.promise
		return new Response(
			JSON.stringify({
				data: [{ b64_json: Buffer.from('x').toString('base64') }],
			}),
			{ status: 200, headers: { 'content-type': 'application/json' } },
		)
	})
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
	const redrawPromise = registry.run(
		'styleLibrary.redrawTrial',
		{ styleId: style.id },
		signal,
	)
	await redrawPromise
	await entered.promise
	const listed = (await registry.run('styleLibrary.list', {}, signal)) as {
		styles: StyleRecord[]
	}
	const active = listed.styles.find((entry) => entry.id === style.id)
	expect(active?.steps.trial.state).toBe('running')
	expect(active?.status).toBe('analyzing')
	await registry.run('styleLibrary.stopAnalysis', { styleId: style.id }, signal)
	gate.resolve()
})
