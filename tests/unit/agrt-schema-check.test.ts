import { compile } from '@earendil-works/pi-schema'
import { expect, test } from 'vitest'
import { characterSchema } from '../../packages/format/src/model/bible'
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
