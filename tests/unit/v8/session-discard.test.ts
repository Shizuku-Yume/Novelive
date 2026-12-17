import { expect, it } from 'vitest'
import { replayScenario } from '../../fixtures/crew-decisions'
import { workA as workId } from '../../fixtures/work-packages/series'

it('跨会话清稿只删本次发送的版本，明确放弃仍按原键清稿', () =>
	replayScenario(async (h) => {
		const { session } = await h.call('session.open', {
			workId,
			role: 'producer',
			anchorKind: 'work',
			anchorId: workId,
		})
		const key = {
			workId,
			kind: 'session' as const,
			ownerId: session.sessionId,
			baseRevision: 0,
		}
		const put = async (text: string, retarget = false) =>
			(await h.call('crew.draft.put', { ...key, content: { text }, retarget }))
				.draft
		const discard = async (draftId: string, updatedAt: number) =>
			(
				await h.call('crew.draft.discard', {
					...key,
					expected: { draftId, updatedAt },
				})
			).discarded
		const first = await put('初稿')
		const edited = await put('后续编辑')
		expect(edited.draftId).toBe(first.draftId)
		expect(edited.updatedAt).toBeGreaterThan(first.updatedAt)
		expect(await discard(first.draftId, first.updatedAt)).toBe(false)
		expect((await h.call('crew.draft.get', key)).draft).toEqual(edited)
		const other = await put('另一稿', true)
		expect(other.draftId).not.toBe(first.draftId)
		expect(await discard(first.draftId, other.updatedAt)).toBe(false)
		expect(await discard(other.draftId, other.updatedAt)).toBe(true)
		expect((await h.call('crew.draft.get', key)).draft).toBeNull()
		await put('明确放弃')
		expect((await h.call('crew.draft.discard', key)).discarded).toBe(true)
	}))
