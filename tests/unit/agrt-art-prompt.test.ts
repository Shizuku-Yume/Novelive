import {
	registerFauxProvider,
	streamSimple,
} from '@earendil-works/pi-ai/compat'
import {
	fauxAssistantMessage,
	fauxToolCall,
} from '@earendil-works/pi-ai/providers/faux'
import { describe, expect, it } from 'vitest'
import { runStructured } from '../../packages/creator/src/agent/index.js'
import {
	imageCapabilities,
	imageReferenceLimit,
} from '../../packages/creator/src/models/image'
import {
	appearanceLock,
	colorLock,
	compileImagePrompt,
	compileSlots,
	type Drawing,
	expressionPreservation,
	moderationHint,
	type PainterSlots,
	painterSlotInput,
	painterSlotSpec,
} from '../../packages/creator/src/pipeline/art/prompt'

const character = {
	id: 'ada',
	name: 'Ada',
	aliases: [],
	status: 'confirmed' as const,
	identity: '冷漠的转校生',
	costumes: [{ id: 'uniform', description: '蓝色制服' }],
	appearance: {
		description: '黑发、蓝眼',
		anchorFeatures: ['黑发', '发卡'],
		keyColors: {
			hair: 'black hair',
			eyes: 'blue eyes',
			clothing: 'blue uniform',
		},
	},
}

const slots: PainterSlots = {
	subject: 'Ada 站在窗前。',
	pose: '单手扶着窗框。',
	camera: '半身取景，视线平齐。',
	lighting: '午后斜光从左侧照入。',
	mood: '安静而克制。',
}

function drawingOf(partial: Partial<Drawing>): Drawing {
	return {
		kind: 'character',
		description: '蓝色制服',
		style: '柔和赛璐璐插画',
		references: [],
		characters: [character],
		keep: [],
		...partial,
	}
}

describe('compileImagePrompt', () => {
	it('compiles slots deterministically into the content position', () => {
		const prompt = compileImagePrompt(drawingOf({ references: [] }), slots)
		const again = compileImagePrompt(drawingOf({ references: [] }), slots)
		expect(prompt).toBe(again)
		expect(prompt).toContain(
			'Ada 站在窗前。 单手扶着窗框。 午后斜光从左侧照入。 安静而克制。',
		)
		expect(prompt).not.toContain('半身取景')
		const scenePrompt = compileImagePrompt(drawingOf({ kind: 'cg' }), slots)
		expect(scenePrompt).toContain('半身取景，视线平齐。')
		expect(prompt).toContain('Draw a costume base sprite.')
	})

	it('locks appearance and colours verbatim from the bible visual fields', () => {
		const prompt = compileImagePrompt(drawingOf({}), slots)
		expect(prompt).toContain('Ada: 黑发、蓝眼 黑发；发卡')
		expect(prompt).toContain(
			'Ada: black hair, blue eyes, blue uniform. These colors come from the description, not from the style references; in a monochrome style, show them as tones.',
		)
	})

	it('falls back to the identity text when no structured appearance exists', () => {
		const { appearance: _dropped, ...plain } = character
		expect(appearanceLock(plain)).toBe('冷漠的转校生')
		expect(colorLock(plain)).toBe('')
		const prompt = compileImagePrompt(drawingOf({ characters: [plain] }), slots)
		expect(prompt).not.toContain('These colors come from the description')
	})

	it('preserves anchorFeatures when appearance.description is empty', () => {
		const emptyDescription = {
			...character,
			appearance: {
				description: '   ',
				anchorFeatures: ['黑发', '发卡'],
			},
		}
		expect(appearanceLock(emptyDescription)).toBe('黑发；发卡')
		const withoutIdentity = {
			...emptyDescription,
			identity: undefined,
		}
		expect(appearanceLock(withoutIdentity)).toBe('黑发；发卡')
		const prompt = compileImagePrompt(
			drawingOf({ characters: [withoutIdentity] }),
			slots,
		)
		expect(prompt).toContain('Ada: 黑发；发卡')
	})

	it('states legacy joined-anchor descriptions only once', () => {
		const legacy = {
			...character,
			appearance: {
				description: '黑发; 发卡',
				anchorFeatures: ['黑发', '发卡'],
			},
		}
		const locked = appearanceLock(legacy)
		expect(locked).toBe('黑发；发卡')
		expect(locked.split('黑发').length - 1).toBe(1)
		expect(locked.split('发卡').length - 1).toBe(1)
		const prompt = compileImagePrompt(
			drawingOf({ characters: [legacy] }),
			slots,
		)
		expect(prompt).toContain('Ada: 黑发；发卡')
	})

	it('declares style references with their numbered positions', () => {
		const drawing = drawingOf({
			references: [
				{ role: 'style', path: 'a.webp', label: '主视觉' },
				{ role: 'style', path: 'b.webp', label: '补充' },
				{ role: 'identity', path: 'c.webp', label: 'ada design' },
			],
		})
		const prompt = compileImagePrompt(drawing, slots)
		expect(prompt).toContain('Images 1–2 are style references only')
		expect(prompt).toContain('Image 3 is the ada design.')
		expect(prompt).toContain(
			'Use the character description and identity reference for the subject, never the style reference.',
		)
	})

	it('locks colors for every cast character in a CG', () => {
		const ben = {
			id: 'ben',
			name: 'Ben',
			aliases: [],
			status: 'confirmed' as const,
			appearance: {
				description: '金发',
				keyColors: {
					hair: 'blond hair',
					eyes: 'green eyes',
					clothing: 'red coat',
				},
			},
		}
		const prompt = compileImagePrompt(
			drawingOf({ kind: 'cg', characters: [character, ben] }),
			slots,
		)
		const colorParagraph = prompt.split('\n')[1]
		expect(colorParagraph).toContain(
			'Ada: black hair, blue eyes, blue uniform.',
		)
		expect(colorParagraph).toContain('Ben: blond hair, green eyes, red coat.')
	})

	it('appends adjustment notes by failure kind and nothing for reseed', () => {
		const drawing = drawingOf({})
		const base = compileImagePrompt(drawing, slots)
		expect(compileImagePrompt(drawing, slots, { kind: 'reseed' })).toBe(base)
		expect(
			compileImagePrompt(drawing, slots, {
				kind: 'technical',
				note: '立绘主体缺失。',
			}),
		).toContain('立绘主体缺失。')
		expect(
			compileImagePrompt(drawing, slots, { kind: 'moderation' }),
		).toContain(moderationHint)
		expect(
			compileImagePrompt(drawing, slots, {
				kind: 'reslot',
				note: '窗外应有雨。',
			}),
		).toContain('窗外应有雨。')
	})

	it('compiles expression edits around the cue, not the style finish', () => {
		const drawing = drawingOf({
			kind: 'expression',
			description: '双眉压低、牙关紧咬',
			keep: ['脸型', '发型'],
			characterDescriptionFallback: '黑发、蓝眼',
		})
		const withCue = compileImagePrompt(
			drawing,
			{ ...slots, expressionCue: '眉下压聚拢、眼睛眯起瞪视、咬紧牙关' },
			undefined,
		)
		expect(withCue).toContain(
			'Edit only the brows, eyes and mouth of Image 1. Expression cue: 眉下压聚拢、眼睛眯起瞪视、咬紧牙关',
		)
		expect(withCue).not.toContain('Finish this as a final')
		expect(withCue).toContain('Preserve: 黑发、蓝眼；脸型；发型')
		// Without a cue the saved description is the cue.
		const withoutCue = compileImagePrompt(drawing, slots, undefined)
		expect(withoutCue).toContain('Expression cue: 双眉压低、牙关紧咬')
	})
})

describe('compileSlots', () => {
	it('flattens slots in fixed order and drops blank parts', () => {
		expect(
			compileSlots({
				subject: '主体。',
				pose: ' ',
				camera: '镜头。',
				lighting: '光。',
				mood: '',
			}),
		).toBe('主体。 镜头。 光。')
	})
})

describe('painterSlotSpec', () => {
	it('builds a kernel spec with the painter prompt asset and slots schema', () => {
		const spec = painterSlotSpec()
		expect(spec.prompt.id).toBe('art.painter')
		expect(spec.prompt.version).toBeGreaterThanOrEqual(1)
		expect(spec.finishTool.name).toBe('submit_image_slots')
		expect(spec.budget).toEqual({ turns: 2, softAt: 1 })
		expect(spec.tools).toEqual([])
		const input = painterSlotInput(drawingOf({ kind: 'expression' }), '简报', {
			feedback: '发卡缺失',
		})
		expect(input.expression).toBe(true)
		expect(input.preservation).toBe(
			expressionPreservation(drawingOf({ kind: 'expression' })),
		)
		expect(input.feedback).toBe('发卡缺失')
		expect(input.fixedFraming).toBe(true)
		expect(spec.task(input)).toContain('expression cue')
		const context = spec.context(input)
		expect(context[0]).toMatchObject({ type: 'text' })
	})

	it('omits preservation for non-expression kinds', () => {
		const input = painterSlotInput(drawingOf({ kind: 'cg' }), '简报')
		expect(input.expression).toBe(false)
		expect(input.preservation).toBeUndefined()
		expect(
			painterSlotInput(drawingOf({ kind: 'character' }), '简报').fixedFraming,
		).toBe(true)
		expect(painterSlotSpec().task(input)).not.toContain('expression cue')
	})
})

describe('imageReferenceLimit', () => {
	it('derives per-family reference caps instead of magic numbers', () => {
		expect(imageReferenceLimit(imageCapabilities('openai'))).toBe(16)
		expect(imageReferenceLimit(imageCapabilities('seedream'))).toBe(10)
	})
})

describe('painterSlotSpec through the kernel', () => {
	it('runStructured produces slots through the finish tool', async () => {
		const provider = registerFauxProvider({ api: 'agrt-painter-test' })
		try {
			const slots = {
				subject: 'Ada 站在窗前。',
				pose: '单手扶着窗框。',
				camera: '半身取景。',
				lighting: '午后斜光。',
				mood: '安静。',
				expressionCue: '眉下压聚拢、咬紧牙关',
			}
			provider.setResponses([
				fauxAssistantMessage(fauxToolCall('submit_image_slots', slots), {
					stopReason: 'toolUse',
				}),
			])
			const result = await runStructured(
				{
					...painterSlotSpec(),
					scope: {
						stage: 'draw',
						assetId: 'ada/uniform/angry',
						key: 'painter:ada/uniform/angry:0',
					},
				},
				painterSlotInput(drawingOf({ kind: 'expression' }), '简报'),
				{
					model: provider.getModel(),
					stream: (model, context, options) =>
						streamSimple(model, context, options as never),
				},
			)
			expect(result.status).toBe('ok')
			if (result.status === 'ok') expect(result.value).toEqual(slots)
		} finally {
			provider.unregister()
		}
	})
})
