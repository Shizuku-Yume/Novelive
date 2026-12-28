import type { DirectionGroup } from '@novelive/creator/contract'
import { describe, expect, it } from 'vitest'
import {
	afterDrawing,
	imageAuthorization,
	needsVerification,
	requestedImages,
	resumeSelection,
	selectImage,
	type Target,
} from '../../packages/ui/src/features/script/artSelection'

const groups: DirectionGroup[] = [undefined, 'a', 'b', 'a', 'c'].map(
	(artId, index) => ({
		reason: `change ${index}`,
		ops: [{ op: 'expression', atLineId: String(index), asset: artId }],
		changes: [],
		artId,
	}),
)

describe('direction artwork selection', () => {
	it('resumes only the confirmed edits, leaving the unpaid offer out of adoption and progress', () => {
		const pair = groups.slice(0, 4)
		const targets: Target[] = [
			{ assetId: 'a', status: 'drawing' },
			{ assetId: 'b', status: 'missing' },
		]
		const draw = { selected: [3], assetIds: ['a'] }
		expect(resumeSelection(pair, targets, draw)).toEqual([3])
		targets[0].status = 'ready'
		const selected = resumeSelection(pair, targets, draw)
		expect(selected).toEqual([3])
		expect(requestedImages(pair, selected, targets)).toEqual([])
		expect(resumeSelection(pair, targets)).toEqual([0, 1, 3])
	})
	it('does not re-select a rejected candidate retained after a failed redraw', () => {
		const previous: Target = {
			assetId: 'a',
			status: 'ready',
			message: 'redraw_failed',
			cachePath: 'previous',
		}
		expect(afterDrawing(groups, [0], [previous], ['a'])).toEqual([0])
	})
	it('keeps a previous selection usable but requires verification before retrying an uncertain redraw', () => {
		const previous: Target = {
			assetId: 'a',
			status: 'ready',
			message: 'redraw_unknown',
			cachePath: 'previous',
		}
		const selected = afterDrawing(groups, [0, 3], [previous], ['a'])
		expect(selected).toEqual([0, 3])
		expect(requestedImages(groups, selected, [previous])).toEqual([])
		expect(afterDrawing(groups, [0], [previous], ['a'])).toEqual([0])
		expect(needsVerification(previous)).toBe(true)
		expect(imageAuthorization([previous])).toEqual({
			assetIds: ['a'],
			imageRequests: 1,
			redraw: true,
		})
	})
	it('requests only the selected unpaid images and counts each once, never resubmitting failures or uncertain requests', () => {
		const targets: Target[] = [
			{ assetId: 'a', status: 'missing' },
			{ assetId: 'b', status: 'unknown' },
			{ assetId: 'c', status: 'failed' },
		]
		const request = requestedImages(groups, [0, 1, 2, 3, 4], targets)
		expect(imageAuthorization(request)).toEqual({
			assetIds: ['a'],
			imageRequests: 1,
			redraw: false,
		})
		expect(imageAuthorization([targets[1]])).toEqual({
			assetIds: ['b'],
			imageRequests: 1,
			redraw: true,
		})
		expect(imageAuthorization([targets[2]])).toEqual({
			assetIds: ['c'],
			imageRequests: 1,
			redraw: false,
		})
	})
	it('keeps a dropped image out of the next consent even when its groups are not adjacent', () => {
		const targets: Target[] = [
			{ assetId: 'a', status: 'missing' },
			{ assetId: 'b', status: 'missing' },
			{ assetId: 'c', status: 'missing' },
		]
		const selected = selectImage(groups, [0, 1, 2, 3, 4], 'a', false)
		expect(
			imageAuthorization(requestedImages(groups, selected, targets)),
		).toEqual({ assetIds: ['b', 'c'], imageRequests: 2, redraw: false })
	})
	it('counts a shared image once and rejects all edits using it without touching existing-only changes', () => {
		const targets: Target[] = [
			{ assetId: 'a', status: 'missing' },
			{ assetId: 'b', status: 'ready' },
			{ assetId: 'c', status: 'missing' },
		]
		const selected = selectImage(groups, [0, 2], 'a', true)
		expect(requestedImages(groups, selected, targets)).toEqual([targets[0]])
		expect(selectImage(groups, selected, 'a', false)).toEqual([0, 2])
	})
	it('retains a partial group selection, excluding uncertain and failed dependencies even if a previous image is cached', () => {
		const targets: Target[] = [
			{ assetId: 'a', status: 'ready' },
			{ assetId: 'b', status: 'unknown', cachePath: 'previous' },
			{ assetId: 'c', status: 'failed' },
		]
		const selected = afterDrawing(groups, [0, 2, 3, 4], targets, [
			'a',
			'b',
			'c',
		])
		expect(selected).toEqual([0, 3])
		expect(requestedImages(groups, selected, targets)).toEqual([])
	})
	it('restores only the retried dependency after a successful retry', () => {
		const targets: Target[] = [
			{ assetId: 'a', status: 'ready' },
			{ assetId: 'b', status: 'ready' },
			{ assetId: 'c', status: 'changed' },
		]
		expect(afterDrawing(groups, [0], targets, ['a'])).toEqual([0, 1, 3])
	})
})
