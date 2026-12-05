import { compile } from '@earendil-works/pi-schema'
import { expect, test } from 'vitest'
import {
	characterSchema,
	characterUpdateSchema,
	styleSchema,
} from '../../packages/format/src/model/bible'
import { continuityLedgerSchema } from '../../packages/format/src/model/pipeline'

test('character voice/evidence optional fields validate', () => {
	const c = compile(characterSchema)
	const valid = {
		id: 'rin',
		name: '凛',
		status: 'confirmed',
		aliases: [],
		voice: {
			samples: [
				{ paragraphId: 'p0001', quote: '灯亮了。' },
				{ paragraphId: 'p0002', quote: '我们走。' },
			],
			notes: '简短',
		},
		evidence: [{ chapterId: 'ch0001', paragraphId: 'p0001' }],
	}
	expect(c.check(valid)).toBe(true)
	expect(
		c.check({
			...valid,
			voice: { samples: [{ paragraphId: 'p0001', quote: 'x' }] },
		}),
	).toBe(false)
	expect(
		c.check({ id: 'rin', name: '凛', status: 'confirmed', aliases: [] }),
	).toBe(true)
})

test('style references keep old entries valid and accept new fields', () => {
	const c = compile(styleSchema)
	const base = { id: 'style', status: 'confirmed', description: '画风' }
	// 旧工程：只有 path/description 的参考照常通过
	expect(
		c.check({
			...base,
			references: [
				{ path: 'assets/style/main-visual.webp', description: '主视觉' },
			],
		}),
	).toBe(true)
	// 新字段 assetType / tags / origin 全部可选且合法值通过
	expect(
		c.check({
			...base,
			references: [
				{
					path: 'assets/style/main-visual.webp',
					description: '主视觉',
					assetType: 'sprite',
					tags: { gender: 'male', age: 'teen' },
					origin: 'sample',
				},
			],
		}),
	).toBe(true)
	// 数量不再受限：4 张以上照常通过
	expect(
		c.check({
			...base,
			references: [1, 2, 3, 4, 5].map((i) => ({
				path: `assets/style/ref-${i}.webp`,
				description: `参考 ${i}`,
			})),
		}),
	).toBe(true)
})

test('style references reject invalid enum values', () => {
	const c = compile(styleSchema)
	const base = { id: 'style', status: 'confirmed', description: '画风' }
	const ref = { path: 'assets/style/main-visual.webp', description: '主视觉' }
	for (const extra of [
		{ assetType: 'portrait' },
		{ tags: { gender: 'x' } },
		{ tags: { age: 'x' } },
		{ origin: 'foo' },
	])
		expect(c.check({ ...base, references: [{ ...ref, ...extra }] })).toBe(false)
})

test('character figure field validates and rejects bad enums', () => {
	const c = compile(characterSchema)
	const base = { id: 'rin', name: '凛', status: 'confirmed', aliases: [] }
	expect(c.check({ ...base, figure: { gender: 'female', age: 'adult' } })).toBe(
		true,
	)
	expect(c.check({ ...base, figure: {} })).toBe(true)
	expect(c.check(base)).toBe(true)
	expect(c.check({ ...base, figure: { gender: 'x' } })).toBe(false)
	expect(c.check({ ...base, figure: { age: 'x' } })).toBe(false)
	// characterUpdateSchema 展开同一组字段，自动继承 figure
	const update = compile(characterUpdateSchema)
	expect(
		update.check({ ...base, figure: { gender: 'male', age: 'elder' } }),
	).toBe(true)
	expect(update.check({ ...base, figure: { gender: 'x' } })).toBe(false)
})

test('continuity ledger schema validates a full ledger', () => {
	const c = compile(continuityLedgerSchema)
	expect(
		c.check({
			formatVersion: 1,
			chapterId: 'ch0001',
			stage: {
				background: 'inn',
				present: [{ character: 'rin', costume: 'coat' }],
			},
			narrative: { facts: [], injuries: [], openThreads: [] },
		}),
	).toBe(true)
	expect(
		c.check({ formatVersion: 1, chapterId: 'ch0001', narrative: {} }),
	).toBe(false)
})
