import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { registerFauxProvider } from '@earendil-works/pi-ai/compat'
import {
	type FauxResponseStep,
	fauxAssistantMessage,
	fauxToolCall,
} from '@earendil-works/pi-ai/providers/faux'
import { getCurrentTools } from '@earendil-works/pi-ai/utils/transcript'
import { defaultWorkSettings } from '@novelive/format/model'
import { describe, expect, it } from 'vitest'
import {
	parseImportedRegexRules,
	validateReplacementRegex,
} from '../../packages/creator/src/config/replacements'
import type { ContextPack } from '../../packages/creator/src/context/index.js'
import type { TextConnection } from '../../packages/creator/src/models/text'
import {
	writeChapterScript,
	writeOneScene,
} from '../../packages/creator/src/pipeline/writing/chapter'
import { applyReplacements } from '../../packages/creator/src/pipeline/writing/nvs'
import { planChapter } from '../../packages/creator/src/pipeline/writing/plan'
import { writeScene } from '../../packages/creator/src/pipeline/writing/scene-write'
import type {
	WriteChapterInput,
	WriteOptions,
} from '../../packages/creator/src/pipeline/writing/types'
import { openProjectDatabase } from '../../packages/creator/src/project/database'

// ---------------------------------------------------------------------------
// Fixtures: one chapter, one character, deterministic ids.
// ---------------------------------------------------------------------------

const paragraphs = [
	{ id: 'p0001', text: '林晓握住星钥，指尖微微发抖。' },
	{ id: 'p0002', text: '"你果然还是来了。"她抬起头，眼里还有泪光。' },
	{ id: 'p0003', text: '他没有回答，只是把伞往她那边又倾了倾。' },
]

const contextPack: ContextPack = {
	chapterId: 'ch0001',
	characters: {
		voice: [
			{
				characterId: 'lin',
				name: 'Lin Xiao',
				samples: [],
			},
		],
		visual: [],
	},
	relations: [],
	terms: [{ original: '星钥', written: 'Star Key' }],
	locations: [],
	rules: { requirements: '', work: [], chapter: [] },
}

function chapterInput(
	overrides: Partial<WriteChapterInput> = {},
): WriteChapterInput {
	return {
		workId: 'work-fixture',
		chapterId: 'ch0001',
		language: '中文',
		paragraphs,
		contextPack,
		settings: defaultWorkSettings(),
		proposeMarks: true,
		preset: { style: '', constraints: '', replacements: [] },
		...overrides,
	}
}

function connection(
	api: string,
	extra: Partial<TextConnection> = {},
): TextConnection {
	// The faux provider's api string satisfies the wire-format slot at runtime;
	// the connection type only admits real wire formats, so tests document the
	// deviation at the cast.
	return {
		baseUrl: 'http://faux.invalid/v1',
		apiKey: 'faux',
		model: 'faux-model',
		format: api,
		compat: 'auto',
		contextWindow: 131072,
		...extra,
	} as unknown as TextConnection
}

let idCounter = 0
function writeOptions(api: string): WriteOptions {
	idCounter = 0
	return {
		connection: connection(api),
		script: {
			assets: [],
			speakers: ['lin'],
			makeId: (size: number) =>
				(++idCounter)
					.toString(16)
					.padStart(size * 2, '0')
					.slice(0, size * 2),
		},
	}
}

// ---------------------------------------------------------------------------
// Scripted responses keyed on the finish tool the kernel constrains.
// ---------------------------------------------------------------------------

type ToolName =
	| 'submit_plan'
	| 'submit_scene'
	| 'check_nvs'
	| 'lookup_bible'
	| 'read_source'

function constrainedTool(context: {
	messages: readonly unknown[]
}): ToolName | undefined {
	const tools = getCurrentTools(context.messages as never)
	const names = new Set(tools.map((tool) => tool.name))
	for (const name of [
		'submit_plan',
		'submit_scene',
		'check_nvs',
		'lookup_bible',
		'read_source',
	] as const)
		if (names.has(name)) return name
	return undefined
}

function answer(tool: string, args: Record<string, unknown>) {
	return fauxAssistantMessage(fauxToolCall(tool, args as never), {
		stopReason: 'toolUse',
	})
}

function repeating(step: FauxResponseStep, copies = 48): FauxResponseStep[] {
	return Array.from({ length: copies }, () => step)
}

const oneScenePlan = {
	scenes: [
		{
			title: '雨檐下',
			from: 'p0001',
			to: 'p0003',
			cast: ['lin'],
			beats: ['握住星钥', '她抬头说话', '他倾伞'],
			targetLines: 6,
		},
	],
}

const twoScenePlan = {
	scenes: [
		{
			title: '雨檐下',
			from: 'p0001',
			to: 'p0002',
			cast: ['lin'],
			beats: ['握住星钥', '她抬头说话'],
			targetLines: 4,
		},
		{
			title: '倾伞',
			from: 'p0003',
			to: 'p0003',
			cast: ['lin'],
			beats: ['他倾伞'],
			targetLines: 2,
		},
	],
}

const badSuffixPlan = {
	scenes: [
		twoScenePlan.scenes[0],
		{ ...twoScenePlan.scenes[1], cast: ['ghost'] },
	],
}

const goodSceneNvs = [
	'scene 雨檐下',
	'source p0001-p0003',
	'',
	'lin: 星钥在我手里。 cont',
	': 她抬起头，眼里还有泪光。',
	'lin: 你果然还是来了。',
	': 他没有回答，只是把伞往她那边又倾了倾。',
].join('\n')

// ---------------------------------------------------------------------------
// chapter.plan verification
// ---------------------------------------------------------------------------

describe('chapter.plan', () => {
	it('accepts a plan covering every paragraph exactly once in order', async () => {
		const provider = registerFauxProvider({ api: 'agrt-plan-ok' })
		try {
			provider.setResponses(
				repeating(() => answer('submit_plan', oneScenePlan)),
			)
			const plan = await planChapter(
				chapterInput(),
				writeOptions('agrt-plan-ok'),
			)
			expect(plan.needsAttention).toBe(false)
			expect(plan.failure).toBeUndefined()
			expect(plan.scenes).toHaveLength(1)
			expect(plan.scenes[0].from).toBe('p0001')
			expect(plan.scenes[0].to).toBe('p0003')
		} finally {
			provider.unregister()
		}
	})

	it('asks for a complete retry instead of sending the model into a suffix-only loop', async () => {
		const api = 'agrt-plan-retry-feedback'
		const provider = registerFauxProvider({ api })
		let calls = 0
		let retryTranscript = ''
		try {
			provider.setResponses(
				repeating((context) => {
					if (++calls === 1) return answer('submit_plan', badSuffixPlan)
					retryTranscript = JSON.stringify(context.messages)
					return answer(
						'submit_plan',
						retryTranscript.includes('Resubmit the complete corrected output')
							? twoScenePlan
							: { scenes: [twoScenePlan.scenes[1]] },
					)
				}),
			)
			const plan = await planChapter(chapterInput(), writeOptions(api))
			expect(plan.needsAttention).toBe(false)
			expect(calls).toBe(2)
			expect(retryTranscript).toContain('/scenes/1: cast contains ids')
			expect(plan.scenes).toEqual(
				twoScenePlan.scenes.map((scene, index) => ({ ...scene, index })),
			)
		} finally {
			provider.unregister()
		}
	})

	it('uses only the corrected plan when the model resubmits every scene', async () => {
		const api = 'agrt-plan-retry-full'
		const provider = registerFauxProvider({ api })
		const corrected = {
			scenes: [
				{ ...twoScenePlan.scenes[0], title: '修订后的星钥' },
				twoScenePlan.scenes[1],
			],
		}
		try {
			provider.setResponses([
				answer('submit_plan', badSuffixPlan),
				answer('submit_plan', corrected),
			])
			const plan = await planChapter(chapterInput(), writeOptions(api))
			expect(plan.needsAttention).toBe(false)
			expect(plan.scenes).toEqual(
				corrected.scenes.map((scene, index) => ({ ...scene, index })),
			)
		} finally {
			provider.unregister()
		}
	})

	it('asks for a shorter complete plan after output is truncated', async () => {
		const api = 'agrt-plan-truncated'
		const provider = registerFauxProvider({ api })
		let retryTranscript = ''
		try {
			provider.setResponses([
				fauxAssistantMessage('章节规划尚未写完', { stopReason: 'length' }),
				...repeating((context) => {
					retryTranscript = JSON.stringify(context.messages)
					return answer(
						'submit_plan',
						retryTranscript.includes('in smaller parts')
							? { scenes: [twoScenePlan.scenes[0]] }
							: twoScenePlan,
					)
				}),
			])
			const plan = await planChapter(chapterInput(), writeOptions(api))
			expect(plan.needsAttention).toBe(false)
			expect(plan.scenes).toEqual(
				twoScenePlan.scenes.map((scene, index) => ({ ...scene, index })),
			)
			expect(provider.state.callCount).toBe(2)
			expect(retryTranscript).toContain('shorten the content')
			expect(retryTranscript).toContain('complete output in one call')
		} finally {
			provider.unregister()
		}
	})

	it('does not merge multiple complete submissions from the same model turn', async () => {
		const api = 'agrt-plan-parallel-finish'
		const provider = registerFauxProvider({ api })
		try {
			provider.setResponses([
				fauxAssistantMessage(
					[
						fauxToolCall('submit_plan', twoScenePlan),
						fauxToolCall('submit_plan', twoScenePlan),
					],
					{ stopReason: 'toolUse' },
				),
			])
			const plan = await planChapter(chapterInput(), writeOptions(api))
			expect(plan.needsAttention).toBe(false)
			expect(plan.scenes).toEqual(
				twoScenePlan.scenes.map((scene, index) => ({ ...scene, index })),
			)
		} finally {
			provider.unregister()
		}
	})

	it('rejects overlapping saved scenes even when chapter endpoints match', async () => {
		const api = 'agrt-plan-overlapping-journal'
		const dir = await mkdtemp(join(tmpdir(), 'agrt-plan-journal-'))
		const db = openProjectDatabase(join(dir, 'project.db'), true)
		const provider = registerFauxProvider({ api })
		try {
			db.prepare(
				`INSERT INTO work (work_id, title, queue_pos, status, created_at)
				 VALUES ('work-fixture', '测试作品', 1, 'active', 1)`,
			).run()
			provider.setResponses([answer('submit_plan', twoScenePlan)])
			const options = { ...writeOptions(api), db }
			await planChapter(chapterInput(), options)
			db.prepare('UPDATE agent_run SET result_json = ?').run(
				JSON.stringify({
					scenes: [twoScenePlan.scenes[0], ...twoScenePlan.scenes],
				}),
			)
			const plan = await planChapter(chapterInput(), options)
			expect(plan.needsAttention).toBe(true)
			expect(plan.scenes).toHaveLength(0)
			expect(plan.failure?.kind).toBe('escalated')
		} finally {
			provider.unregister()
			db.close()
			await rm(dir, { recursive: true, force: true })
		}
	})

	it('rejects a plan that leaves paragraphs uncovered and degrades with a visible failure', async () => {
		const provider = registerFauxProvider({ api: 'agrt-plan-gap' })
		try {
			// First submission stops at p0002 (leaves p0003 uncovered); the kernel
			// rejects it back into the conversation, and the model resubmits the
			// same broken plan — a structured run is capped at 2 turns, so the
			// escalation surfaces as a visible failure instead of a fabricated plan.
			provider.setResponses(
				repeating(() =>
					answer('submit_plan', {
						scenes: [
							{
								title: 'partial',
								from: 'p0001',
								to: 'p0002',
								cast: ['lin'],
								beats: ['a', 'b'],
								targetLines: 4,
							},
						],
					}),
				),
			)
			const plan = await planChapter(
				chapterInput(),
				writeOptions('agrt-plan-gap'),
			)
			expect(plan.needsAttention).toBe(true)
			expect(plan.scenes).toHaveLength(0)
			// No fabricated whole-chapter plan — the failure reason is visible.
			expect(plan.failure?.kind).toBe('escalated')
		} finally {
			provider.unregister()
		}
	})

	it('rejects unknown cast ids and overlapping scenes', async () => {
		const provider = registerFauxProvider({ api: 'agrt-plan-cast' })
		try {
			let calls = 0
			provider.setResponses(
				repeating(() => {
					calls++
					if (calls === 1)
						return answer('submit_plan', {
							scenes: [
								{
									title: 'bad cast',
									from: 'p0001',
									to: 'p0003',
									cast: ['lin', 'ghost'],
									beats: ['a', 'b'],
									targetLines: 4,
								},
							],
						})
					return answer('submit_plan', oneScenePlan)
				}),
			)
			const plan = await planChapter(
				chapterInput(),
				writeOptions('agrt-plan-cast'),
			)
			// The kernel rejects the first submission item-by-item; the resubmission is clean.
			expect(plan.scenes[0].cast).toEqual(['lin'])
		} finally {
			provider.unregister()
		}
	})
})

// ---------------------------------------------------------------------------
// scene.write: tools, compile feedback in-conversation, partial at cap
// ---------------------------------------------------------------------------

describe('scene.write', () => {
	it('compiles through check_nvs diagnostics inside the same conversation then submits', async () => {
		const provider = registerFauxProvider({ api: 'agrt-scene-fix' })
		try {
			let submitted = false
			const requests: string[] = []
			provider.setResponses(
				repeating((context) => {
					const tool = constrainedTool(context)
					requests.push(JSON.stringify(context.messages))
					if (tool === 'check_nvs')
						return answer('check_nvs', { nvs: goodSceneNvs })
					if (tool === 'submit_scene') {
						submitted = true
						return answer('submit_scene', {
							nvs: goodSceneNvs,
							proposedMarks: [],
						})
					}
					return answer(tool ?? 'submit_scene', {
						nvs: goodSceneNvs,
						proposedMarks: [],
					})
				}),
			)
			const outcome = await writeScene(
				{
					...chapterInput(),
					scene: {
						index: 0,
						title: '雨檐下',
						from: 'p0001',
						to: 'p0003',
						cast: ['lin'],
						beats: ['握住星钥'],
						targetLines: 5,
					},
				},
				writeOptions('agrt-scene-fix'),
				'write:ch0001:scene:0',
			)
			expect(submitted).toBe(true)
			expect(outcome.needsAttention).toBe(false)
			expect(outcome.policyBlocked).toBe(false)
			expect(outcome.nvs).toContain('你果然还是来了')
		} finally {
			provider.unregister()
		}
	})

	it('flags the scene needsAttention when the turn cap is hit without a clean submit', async () => {
		const provider = registerFauxProvider({ api: 'agrt-scene-cap' })
		try {
			// The model keeps calling check_nvs forever, never submits: the 6-turn
			// budget forces a finish-only final submission. Whatever it then
			// submits is partial — flagged needsAttention, never thrown.
			provider.setResponses(
				repeating((context) => {
					const tool = constrainedTool(context)
					if (tool === 'check_nvs')
						return answer('check_nvs', { nvs: goodSceneNvs })
					// Forced finish-only round: submit a non-compiling draft.
					return answer('submit_scene', {
						nvs: 'scene broken\nsource p0001-p0002\n\n: 覆盖不对的段落。',
						proposedMarks: [],
					})
				}),
			)
			const outcome = await writeScene(
				{
					...chapterInput(),
					scene: {
						index: 0,
						title: '雨檐下',
						from: 'p0001',
						to: 'p0003',
						cast: ['lin'],
						beats: ['握住星钥'],
						targetLines: 5,
					},
				},
				writeOptions('agrt-scene-cap'),
				'write:ch0001:scene:0',
			)
			expect(outcome.needsAttention).toBe(true)
			expect(outcome.nvs.length).toBeGreaterThan(0)
		} finally {
			provider.unregister()
		}
	})

	it('rejects a submission whose compile diagnostics come back as the rejection reason', async () => {
		const provider = registerFauxProvider({ api: 'agrt-scene-diag' })
		try {
			let first = true
			provider.setResponses(
				repeating((context) => {
					const tool = constrainedTool(context)
					if (tool === 'submit_scene' && first) {
						first = false
						// Wrong source coverage: the scene must cover p0001-p0003.
						return answer('submit_scene', {
							nvs: 'scene 雨檐下\nsource p0001\n\nlin: 只覆盖了一段。',
							proposedMarks: [],
						})
					}
					return answer(tool ?? 'submit_scene', {
						nvs: goodSceneNvs,
						proposedMarks: [],
					})
				}),
			)
			const outcome = await writeScene(
				{
					...chapterInput(),
					scene: {
						index: 0,
						title: '雨檐下',
						from: 'p0001',
						to: 'p0003',
						cast: ['lin'],
						beats: ['握住星钥'],
						targetLines: 5,
					},
				},
				writeOptions('agrt-scene-diag'),
				'write:ch0001:scene:0',
			)
			// The second, clean submission lands.
			expect(outcome.needsAttention).toBe(false)
		} finally {
			provider.unregister()
		}
	})

	it('carries proposedMarks from submit_scene into the outcome', async () => {
		const provider = registerFauxProvider({ api: 'agrt-scene-mark' })
		try {
			provider.setResponses(
				repeating(() =>
					answer('submit_scene', {
						nvs: goodSceneNvs,
						proposedMarks: [
							{
								name: 'tremble',
								css: 'color: red; letter-spacing: 0.1em',
								perChar: true,
							},
						],
					}),
				),
			)
			const outcome = await writeScene(
				{
					...chapterInput(),
					scene: {
						index: 0,
						title: '雨檐下',
						from: 'p0001',
						to: 'p0003',
						cast: ['lin'],
						beats: ['握住星钥'],
						targetLines: 5,
					},
				},
				writeOptions('agrt-scene-mark'),
				'write:ch0001:scene:0',
			)
			expect(outcome.proposedMarks).toEqual([
				{
					name: 'tremble',
					css: 'color: red; letter-spacing: 0.1em',
					perChar: true,
				},
			])
		} finally {
			provider.unregister()
		}
	})
})

// ---------------------------------------------------------------------------
// Writer preset: all four fields live
// ---------------------------------------------------------------------------

describe('writer preset', () => {
	it('applies regex replacements in order, honoring flags, capture groups, and enabled state', () => {
		expect(
			applyReplacements('<think>internal</think>hello woorld, WOORLD [tag]', [
				{
					name: 'strip think',
					find: '<think>[\\s\\S]*?</think>',
					flags: 'gi',
					replace: '',
				},
				{ find: 'woorld', flags: 'gi', replace: 'world' },
				{ find: '\\[(\\w+)\\]', flags: 'g', replace: '($1)' },
				{ find: 'world', flags: 'g', replace: 'disabled', enabled: false },
			]),
		).toBe('hello world, world (tag)')
		expect(
			applyReplacements('foo foo', [
				{ find: 'foo', flags: '', replace: 'bar' },
			]),
		).toBe('bar foo')
		expect(validateReplacementRegex('[unclosed', 'g')).not.toBeNull()
		expect(validateReplacementRegex('abc', 'z')).not.toBeNull()
	})

	it('imports SillyTavern regex JSON and skips context-only rules', () => {
		const payload = JSON.stringify({
			extensions: {
				regex_scripts: [
					{
						scriptName: '去除思考过程',
						findRegex: '/<think>[\\s\\S]*?<\\/think>/gi',
						replaceString: '',
						placement: [2],
						disabled: false,
						markdownOnly: true,
						promptOnly: false,
					},
					{
						scriptName: '包装匹配',
						findRegex: '/「([^」]+)」/g',
						replaceString: '{{match}}',
						placement: [2],
						disabled: true,
						markdownOnly: false,
						promptOnly: false,
					},
					{
						scriptName: '改写上下文状态栏',
						findRegex: '/<status>[\\s\\S]*?<\\/status>/g',
						replaceString: '',
						placement: [2],
						disabled: false,
						markdownOnly: false,
						promptOnly: true,
					},
					{
						scriptName: '仅改用户输入',
						findRegex: '/foo/g',
						replaceString: 'bar',
						placement: [1],
						disabled: false,
						markdownOnly: false,
						promptOnly: false,
					},
				],
			},
		})
		const result = parseImportedRegexRules(payload)
		expect(result).toEqual({
			ok: true,
			rules: [
				{
					name: '去除思考过程',
					find: '<think>[\\s\\S]*?<\\/think>',
					flags: 'gi',
					replace: '',
				},
				{
					name: '包装匹配',
					find: '「([^」]+)」',
					flags: 'g',
					replace: '$&',
					enabled: false,
				},
			],
			skippedContext: 2,
			skippedInvalid: 0,
		})
		expect(parseImportedRegexRules('not json')).toEqual({
			ok: false,
			error: 'invalid_json',
		})
	})

	it('applies preset replacements to submitted NVS before compile in the pipeline', async () => {
		const provider = registerFauxProvider({ api: 'agrt-preset-repl' })
		try {
			provider.setResponses(
				repeating(() =>
					answer('submit_scene', {
						// The model writes a typo the preset corrects.
						nvs: goodSceneNvs.replace('你果然还是来了', '你果然还是來了'),
						proposedMarks: [],
					}),
				),
			)
			const input = chapterInput()
			input.preset = {
				style: 'lyrical',
				constraints: 'no gore',
				replacements: [{ find: '來', replace: '来' }],
			}
			const outcome = await writeScene(
				{
					...input,
					scene: {
						index: 0,
						title: '雨檐下',
						from: 'p0001',
						to: 'p0003',
						cast: ['lin'],
						beats: ['握住星钥'],
						targetLines: 5,
					},
				},
				writeOptions('agrt-preset-repl'),
				'write:ch0001:scene:0',
			)
			expect(outcome.needsAttention).toBe(false)
			expect(outcome.nvs).toContain('你果然还是来了')
			expect(outcome.nvs).not.toContain('來')
		} finally {
			provider.unregister()
		}
	})

	it('applies output regex post-processing without altering prompt context', async () => {
		const provider = registerFauxProvider({ api: 'agrt-preset-postproc' })
		try {
			const seenContexts: string[] = []
			provider.setResponses(
				repeating((context) => {
					seenContexts.push(JSON.stringify(context))
					return answer('submit_scene', {
						nvs: `<think>draft reasoning</think>\n${goodSceneNvs}`,
						proposedMarks: [],
					})
				}),
			)
			const input = chapterInput()
			input.paragraphs = input.paragraphs.map((p, idx) =>
				idx === 0 ? { ...p, text: `${p.text} <think>原文保留</think>` } : p,
			)
			input.preset = {
				style: '简洁',
				constraints: '',
				replacements: [
					{
						name: '去思考',
						find: '<think>[\\s\\S]*?</think>\\s*',
						flags: 'gi',
						replace: '',
					},
				],
			}
			const outcome = await writeScene(
				{
					...input,
					scene: {
						index: 0,
						title: '雨檐下',
						from: 'p0001',
						to: 'p0003',
						cast: ['lin'],
						beats: ['握住星钥'],
						targetLines: 5,
					},
				},
				writeOptions('agrt-preset-postproc'),
				'write:ch0001:scene:0',
			)
			expect(outcome.needsAttention).toBe(false)
			expect(outcome.nvs).not.toContain('<think>')
			// Context sent to the model is untouched by output post-processing regexes.
			expect(seenContexts.length).toBeGreaterThan(0)
			expect(seenContexts[0]).toContain('<think>原文保留</think>')
		} finally {
			provider.unregister()
		}
	})

	it('omits sampling fields the preset leaves unset', async () => {
		const provider = registerFauxProvider({ api: 'agrt-preset-unset' })
		try {
			const observed: {
				temperature?: number
				topP?: unknown
			}[] = []
			provider.setResponses(
				repeating((_context, options) => {
					observed.push({
						temperature: options?.temperature,
						topP: (options?.samplingParams as { top_p?: unknown } | undefined)
							?.top_p,
					})
					return answer('submit_scene', {
						nvs: goodSceneNvs,
						proposedMarks: [],
					})
				}),
			)
			const input = chapterInput()
			input.preset = { style: '', constraints: '', replacements: [] }
			await writeScene(
				{
					...input,
					scene: {
						index: 0,
						title: '雨檐下',
						from: 'p0001',
						to: 'p0003',
						cast: ['lin'],
						beats: ['握住星钥'],
						targetLines: 5,
					},
				},
				writeOptions('agrt-preset-unset'),
				'write:ch0001:scene:0',
			)
			expect(observed.length).toBeGreaterThan(0)
			for (const request of observed) {
				expect(request.temperature).toBeUndefined()
				expect(request.topP).toBeUndefined()
			}
		} finally {
			provider.unregister()
		}
	})

	it('reruns the model instead of reusing the journal when the preset changes', async () => {
		const dir = await mkdtemp(join(tmpdir(), 'agrt-writer-journal-'))
		const db = openProjectDatabase(join(dir, 'project.db'), true)
		try {
			db.prepare(
				`INSERT INTO work (work_id, title, queue_pos, status, created_at)
				 VALUES ('work-fixture', '测试作品', 1, 'active', 1)`,
			).run()

			const runWithPreset = async (
				preset: WriteChapterInput['preset'],
				responses: FauxResponseStep[] = repeating((context) => {
					const tool = constrainedTool(context)
					if (tool === 'submit_plan') return answer('submit_plan', oneScenePlan)
					return answer('submit_scene', {
						nvs: goodSceneNvs,
						proposedMarks: [],
					})
				}),
			) => {
				const provider = registerFauxProvider({ api: 'agrt-preset-journal' })
				try {
					provider.setResponses(responses)
					const result = await writeChapterScript(chapterInput({ preset }), {
						...writeOptions('agrt-preset-journal'),
						db,
					})
					return { result, calls: provider.state.callCount }
				} finally {
					provider.unregister()
				}
			}

			const basePreset: WriteChapterInput['preset'] = {
				style: '简洁',
				constraints: '',
				replacements: [],
			}

			// First run populates both chapter.plan and scene.write in the journal.
			const first = await runWithPreset(basePreset)
			expect(first.calls).toBe(2)
			expect(first.result.ok).toBe(true)

			// Identical preset reuses both cached runs with zero model calls.
			const second = await runWithPreset(basePreset, [])
			expect(second.calls).toBe(0)
			expect(second.result.scenes[0].runId).toBe(first.result.scenes[0].runId)

			// Changing style invalidates scene.write (chapter.plan does not use style).
			const third = await runWithPreset({ ...basePreset, style: '华丽' })
			expect(third.calls).toBe(1)
			expect(third.result.scenes[0].runId).not.toBe(
				first.result.scenes[0].runId,
			)

			// Changing replacements invalidates scene.write and applies the new rule.
			const fourth = await runWithPreset({
				...basePreset,
				style: '华丽',
				replacements: [{ find: '星钥', replace: '星之钥' }],
			})
			expect(fourth.calls).toBe(1)
			expect(fourth.result.script).toContain('星之钥')

			// Changing constraints invalidates scene.write while chapter.plan stays cached.
			const fifth = await runWithPreset({
				...basePreset,
				style: '华丽',
				constraints: '避免倒装',
				replacements: [{ find: '星钥', replace: '星之钥' }],
			})
			expect(fifth.calls).toBe(1)
		} finally {
			db.close()
			await rm(dir, { recursive: true, force: true })
		}
	})
})

// ---------------------------------------------------------------------------
// Chapter orchestration: plan then scenes in order, degraded scene never aborts
// ---------------------------------------------------------------------------

describe('writeChapterScript', () => {
	it('writes every scene of the plan in order and assembles the chapter', async () => {
		const provider = registerFauxProvider({ api: 'agrt-chapter' })
		try {
			provider.setResponses(
				repeating((context) => {
					const tool = constrainedTool(context)
					if (tool === 'submit_plan') return answer('submit_plan', oneScenePlan)
					return answer('submit_scene', {
						nvs: goodSceneNvs,
						proposedMarks: [],
					})
				}),
			)
			const result = await writeChapterScript(
				chapterInput(),
				writeOptions('agrt-chapter'),
			)
			expect(result.ok).toBe(true)
			expect(result.scenes).toHaveLength(1)
			expect(result.script).toContain('scene 雨檐下')
			expect(result.compiled).toHaveLength(1)
			expect(result.needsAttention).toBe(false)
		} finally {
			provider.unregister()
		}
	})
})

// ---------------------------------------------------------------------------
// Moderation (spec §4.9): a policy block marks only its scene; the caller
// rewrites just that scene through writeOneScene with red lines.
// ---------------------------------------------------------------------------

const sceneOneNvs = [
	'scene 雨檐下',
	'source p0001-p0002',
	'',
	': 林晓握住星钥，指尖微微发抖。',
	'lin: 你果然还是来了。',
].join('\n')

const sceneTwoNvs = [
	'scene 倾伞',
	'source p0003-p0003',
	'',
	': 他没有回答，只是把伞往她那边又倾了倾。',
].join('\n')

function moderationRefusal() {
	return fauxAssistantMessage('The request was refused.', {
		stopReason: 'error',
		errorMessage:
			'content_filter: the response was blocked by the content policy moderation system',
	})
}

describe('moderation blocking (spec §4.9)', () => {
	it('marks only the blocked scene policyBlocked and keeps the other scenes untouched', async () => {
		const provider = registerFauxProvider({ api: 'agrt-mod-scene' })
		try {
			provider.setResponses(
				repeating((context) => {
					const tool = constrainedTool(context)
					if (tool === 'submit_plan') return answer('submit_plan', twoScenePlan)
					const text = JSON.stringify(context.messages)
					// The second scene's run is refused by moderation on every turn.
					if (text.includes('source range: p0003-p0003'))
						return moderationRefusal()
					return answer('submit_scene', {
						nvs: sceneOneNvs,
						proposedMarks: [],
					})
				}),
			)
			const result = await writeChapterScript(
				chapterInput(),
				writeOptions('agrt-mod-scene'),
			)
			// Exactly one scene blocked — the one covering p0003.
			expect(result.policyBlockedScenes).toEqual([1])
			expect(result.scenes).toHaveLength(2)
			expect(result.scenes[0].policyBlocked).toBe(false)
			expect(result.scenes[0].needsAttention).toBe(false)
			expect(result.scenes[1].policyBlocked).toBe(true)
			expect(result.scenes[1].needsAttention).toBe(true)
			// The clean scene's text survives verbatim in the chapter script; the
			// blocked scene contributes nothing fabricated in its place.
			expect(result.script).toContain('你果然还是来了')
			expect(result.script).not.toContain('只是把伞往她那边又倾了倾')
			expect(result.needsAttention).toBe(true)
		} finally {
			provider.unregister()
		}
	})

	it('rewrites a blocked scene through writeOneScene with the red lines as the mandatory constraint', async () => {
		const provider = registerFauxProvider({ api: 'agrt-mod-rewrite' })
		try {
			let sawRedLines = false
			let sawCurrentNvs = false
			provider.setResponses(
				repeating((context) => {
					const text = JSON.stringify(context.messages)
					if (
						text.includes('RED LINES') &&
						text.includes('Keep the adaptation non-graphic')
					)
						sawRedLines = true
					if (text.includes('This is a rewrite of an existing scene'))
						sawCurrentNvs = true
					return answer('submit_scene', {
						nvs: sceneTwoNvs,
						proposedMarks: [],
					})
				}),
			)
			const outcome = await writeOneScene(
				{
					...chapterInput(),
					redLines: [
						'Keep the adaptation non-graphic. Use implication instead of explicit detail.',
					],
					scene: {
						index: 1,
						title: '倾伞',
						from: 'p0003',
						to: 'p0003',
						cast: ['lin'],
						beats: ['他倾伞'],
						targetLines: 2,
					},
					rewrite: { currentNvs: '' },
				},
				writeOptions('agrt-mod-rewrite'),
			)
			expect(outcome.policyBlocked).toBe(false)
			expect(outcome.needsAttention).toBe(false)
			expect(outcome.nvs).toContain('只是把伞往她那边又倾了倾')
			// The red lines reach the scene.write assignment as mandatory rules,
			// and the rewrite brief rides the same run.
			expect(sawRedLines).toBe(true)
			expect(sawCurrentNvs).toBe(true)
		} finally {
			provider.unregister()
		}
	})

	it('a still-blocked red-line rewrite reports policyBlocked instead of fabricating text', async () => {
		const provider = registerFauxProvider({ api: 'agrt-mod-twice' })
		try {
			provider.setResponses(repeating(() => moderationRefusal()))
			const outcome = await writeOneScene(
				{
					...chapterInput(),
					redLines: ['Keep the adaptation non-graphic.'],
					scene: {
						index: 1,
						title: '倾伞',
						from: 'p0003',
						to: 'p0003',
						cast: ['lin'],
						beats: ['他倾伞'],
						targetLines: 2,
					},
					rewrite: { currentNvs: sceneTwoNvs },
				},
				writeOptions('agrt-mod-twice'),
			)
			expect(outcome.policyBlocked).toBe(true)
			expect(outcome.needsAttention).toBe(true)
			// The best-effort text of a blocked rewrite is the pre-rewrite scene,
			// never invented replacement content.
			expect(outcome.nvs).toBe(sceneTwoNvs)
		} finally {
			provider.unregister()
		}
	})

	it('marks the failure visible and writes per source paragraph when chapter.plan is policy_blocked', async () => {
		const provider = registerFauxProvider({ api: 'agrt-mod-plan' })
		try {
			let sawNvsAssetInSystem = false
			provider.setResponses(
				repeating((context) => {
					const tool = constrainedTool(context)
					if (tool === 'submit_plan') return moderationRefusal()
					const text = JSON.stringify(context.messages)
					if (
						text.includes('## NVS script format') &&
						text.includes('### Example — faithful adaptation')
					)
						sawNvsAssetInSystem = true
					return answer('submit_scene', {
						nvs: goodSceneNvs,
						proposedMarks: [],
					})
				}),
			)
			const result = await writeChapterScript(
				chapterInput(),
				writeOptions('agrt-mod-plan'),
			)
			expect(result.plan.failure?.kind).toBe('policy_blocked')
			expect(result.plan.needsAttention).toBe(true)
			expect(result.needsAttention).toBe(true)
			// No fabricated whole-chapter plan: one scene per source paragraph.
			expect(result.scenes).toHaveLength(3)
			expect(result.script).toContain('你果然还是来了')
			expect(sawNvsAssetInSystem).toBe(true)
		} finally {
			provider.unregister()
		}
	})
})
