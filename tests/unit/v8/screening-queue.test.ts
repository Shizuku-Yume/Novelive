import { expect, it } from 'vitest'
import {
	type AnchoredFinding,
	findingId,
	orderedFindings,
	resolveFinding,
} from '../../../packages/ui/src/features/script/screening-queue'

const original: AnchoredFinding = {
	lineIds: ['0002', '0003'],
	kind: 'away',
	key: 'before',
	subject: 'alice',
	sceneId: '00000001',
	from: '0002',
	through: '0003',
	count: 2,
	context: [],
}
const lines = new Map([
	['0001', 1],
	['0002', 2],
	['0003', 3],
	['0004', 4],
])

it('keeps the script order within each severity and restores a dismissed issue only if its evidence changes', () => {
	const sample = { ...original, key: 'sample', kind: 'sample' as const }
	const arrival = {
		...original,
		key: 'entrance',
		kind: 'misattributed' as const,
	}
	const state = { ...original, key: 'state', kind: 'state' as const }
	const changed = { ...original, key: 'after' }
	expect(
		orderedFindings(
			[sample, original, arrival, changed, state],
			[original.key],
		),
	).toEqual([arrival, state, changed, sample])
	expect(findingId(changed)).toBe(findingId(original))
})

it('rechecks the original span even when its fingerprint changes or part of a grouped issue is fixed', () => {
	const remaining = { ...original, key: 'after', from: '0003', count: 1 }
	const other = { ...original, sceneId: '00000002' }
	const disjoint = { ...original, from: '0004', through: '0004' }
	expect(resolveFinding(original, [other, disjoint, remaining], lines)).toEqual(
		{ status: 'present', finding: remaining },
	)
	expect(resolveFinding(original, [other, disjoint], lines).status).toBe(
		'clear',
	)
})

it('keeps shifted groups but rejects an inserted row even with unchanged endpoints', () => {
	const shifted = new Map([
		['0002', 4],
		['0003', 5],
	])
	expect(resolveFinding(original, [original], shifted).status).toBe('present')
	const widened = { ...original, lineIds: ['0002', '0005', '0003'], count: 3 }
	const inserted = new Map([
		['0002', 4],
		['0005', 5],
		['0003', 6],
	])
	expect(findingId(widened)).not.toBe(findingId(original))
	expect(resolveFinding(original, [widened], inserted).status).toBe('changed')
	const replaced = new Map([
		['0002', 4],
		['0006', 5],
		['0003', 6],
	])
	expect(resolveFinding(widened, [widened], replaced).status).toBe('changed')
})

it('does not silently widen a batch request or report a deleted anchor as fixed', () => {
	expect(
		resolveFinding(original, [{ ...original, from: '0001' }], lines).status,
	).toBe('changed')
	expect(resolveFinding(original, [], new Map([['0003', 2]])).status).toBe(
		'missing',
	)
	expect(
		resolveFinding(
			original,
			[],
			new Map([
				['0002', 3],
				['0003', 2],
			]),
		).status,
	).toBe('missing')
})
