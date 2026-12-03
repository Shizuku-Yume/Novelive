import { describe, expect, it } from 'vitest'
import { diffSceneEdits } from '../../packages/ui/src/pages/editor/line-diff'

const scene = [
	'scene 旧屋',
	'source p0001-p0001',
	'',
	'@bg room/dusk',
	'@show rin/coat/neutral center',
	'rin: 灯亮了。 #a001',
	'',
	': 旁白一句。 #a002',
	'rin: 走吧。 #a003',
	'',
].join('\n')

describe('diffSceneEdits (editor.)', () => {
	it('returns no edits for an unchanged draft', () => {
		expect(diffSceneEdits(scene, scene)).toEqual({ edits: [], blocked: false })
	})

	it('diffs a single text change into one text edit', () => {
		const draft = scene.replace('rin: 灯亮了。 #a001', 'rin: 灯灭了。 #a001')
		const { edits, blocked } = diffSceneEdits(scene, draft)
		expect(blocked).toBe(false)
		expect(edits).toEqual([
			{
				kind: 'text',
				lineId: 'a001',
				previous: 'rin: 灯亮了。 #a001',
				next: 'rin: 灯灭了。 #a001',
			},
		])
	})

	it('diffs several text changes into several text edits', () => {
		const draft = scene
			.replace('rin: 灯亮了。 #a001', 'rin: 灯灭了。 #a001')
			.replace(': 旁白一句。 #a002', ': 旁白两句。 #a002')
		const { edits, blocked } = diffSceneEdits(scene, draft)
		expect(blocked).toBe(false)
		expect(edits).toHaveLength(2)
		expect(edits.map((edit) => edit.kind)).toEqual(['text', 'text'])
	})

	it('diffs a new narration line into an insert anchored to the line above', () => {
		const draft = scene.replace(
			'rin: 灯亮了。 #a001',
			'rin: 灯亮了。 #a001\n: 新插入的旁白。',
		)
		const { edits, blocked } = diffSceneEdits(scene, draft)
		expect(blocked).toBe(false)
		expect(edits).toEqual([
			{
				kind: 'insert',
				afterLineId: 'a001',
				lineId: '',
				text: ': 新插入的旁白。',
			},
		])
	})

	it('anchors a scene-top insert to null', () => {
		const draft = scene.replace(
			'rin: 灯亮了。 #a001',
			': 开场旁白。\nrin: 灯亮了。 #a001',
		)
		const { edits, blocked } = diffSceneEdits(scene, draft)
		expect(blocked).toBe(false)
		expect(edits).toEqual([
			{ kind: 'insert', afterLineId: null, lineId: '', text: ': 开场旁白。' },
		])
	})

	it('diffs deleting a line into a delete edit', () => {
		const draft = scene.replace(': 旁白一句。 #a002\n', '')
		const { edits, blocked } = diffSceneEdits(scene, draft)
		expect(blocked).toBe(false)
		expect(edits).toEqual([{ kind: 'delete', lineId: 'a002' }])
	})

	it('diffs moving a line past another into a move edit with a static anchor', () => {
		// a003 移到 a001 之前（场景顶部）。
		const lines = scene.split('\n')
		const a003 = lines.findIndex((row) => row.includes('#a003'))
		const row = lines.splice(a003, 1)[0]
		const a001 = lines.findIndex((r) => r.includes('#a001'))
		lines.splice(a001, 0, row as string)
		const { edits, blocked } = diffSceneEdits(scene, lines.join('\n'))
		expect(blocked).toBe(false)
		expect(edits).toEqual([
			{ kind: 'move', lineId: 'a003', afterLineId: null, block: ['a003'] },
		])
	})

	it('does not treat moved lines as delete+insert, keeping ids stable', () => {
		// a002 与 a003 交换顺序。
		const lines = scene.split('\n')
		const i2 = lines.findIndex((row) => row.includes('#a002'))
		const i3 = lines.findIndex((row) => row.includes('#a003'))
		const row2 = lines[i2] as string
		lines[i2] = lines[i3] as string
		lines[i3] = row2
		const draft = lines.join('\n')
		const { edits, blocked } = diffSceneEdits(scene, draft)
		expect(blocked).toBe(false)
		expect(edits.some((edit) => edit.kind === 'delete')).toBe(false)
		expect(edits.some((edit) => edit.kind === 'insert')).toBe(false)
		expect(edits.filter((edit) => edit.kind === 'move')).not.toHaveLength(0)
	})

	it('multi-line move chains keep the draft order (reverse emission per anchor)', () => {
		// 回归（ED-3 保存错位）：把 a001+a002 一起移到底部是连击下移的
		// 自然结果——两条移动共享锚 a005，发射顺序必须是先 a002 后 a001，
		// 后端逐条落到锚后，a001 最后停在 a002 上面，顺序与草稿一致。
		const five = [
			'scene 屋',
			'source p0001-p0001',
			'',
			': 一 #a001',
			': 二 #a002',
			': 三 #a003',
			': 四 #a004',
			': 五 #a005',
			'',
		].join('\n')
		const bottomFirst = five
			.replace(': 一 #a001\n', '')
			.replace(': 二 #a002\n', '')
			.replace(': 五 #a005', ': 五 #a005\n: 一 #a001\n: 二 #a002')
		const { edits, blocked } = diffSceneEdits(five, bottomFirst)
		expect(blocked).toBe(false)
		const moves = edits.filter((edit) => edit.kind === 'move')
		expect(moves).toEqual([
			{ kind: 'move', lineId: 'a002', afterLineId: 'a005', block: ['a002'] },
			{ kind: 'move', lineId: 'a001', afterLineId: 'a005', block: ['a001'] },
		])
		// 逐条模拟后端的「移到锚后」：最终顺序必须等于草稿顺序。
		let order = ['a001', 'a002', 'a003', 'a004', 'a005']
		for (const edit of moves) {
			if (edit.kind !== 'move') continue
			order = order.filter((id) => id !== edit.lineId)
			order.splice(
				order.indexOf(edit.afterLineId as string) + 1,
				0,
				edit.lineId,
			)
		}
		expect(order).toEqual(['a003', 'a004', 'a005', 'a001', 'a002'])
	})

	it('same-anchor move chains from the middle keep the draft order', () => {
		// 第二个回归：a001→a004、a003→a004。最终序 a002 a004 a001 a003。
		const five = [
			'scene 屋',
			'source p0001-p0001',
			'',
			': 一 #a001',
			': 二 #a002',
			': 三 #a003',
			': 四 #a004',
			': 五 #a005',
			'',
		].join('\n')
		const reordered = [
			'scene 屋',
			'source p0001-p0001',
			'',
			': 二 #a002',
			': 四 #a004',
			': 一 #a001',
			': 三 #a003',
			': 五 #a005',
			'',
		].join('\n')
		const { edits, blocked } = diffSceneEdits(five, reordered)
		expect(blocked).toBe(false)
		const moves = edits.filter((edit) => edit.kind === 'move')
		expect(moves).toEqual([
			{ kind: 'move', lineId: 'a003', afterLineId: 'a004', block: ['a003'] },
			{ kind: 'move', lineId: 'a001', afterLineId: 'a004', block: ['a001'] },
		])
		let order = ['a001', 'a002', 'a003', 'a004', 'a005']
		for (const edit of moves) {
			if (edit.kind !== 'move') continue
			order = order.filter((id) => id !== edit.lineId)
			order.splice(
				order.indexOf(edit.afterLineId as string) + 1,
				0,
				edit.lineId,
			)
		}
		expect(order).toEqual(['a002', 'a004', 'a001', 'a003', 'a005'])
	})

	it('excludeMoves drops reorderings that originate outside the draft', () => {
		// 「采用我的版本」冲突解决：saved 里 a001/a002 已被外部交换——
		// 重排在对比视图里不可见，静默回退别人的排序不公平；带
		// excludeMoves 时这一类移动不发出，创作者自己的改动照常。
		const lines = scene.split('\n')
		const i1 = lines.findIndex((row) => row.includes('#a001'))
		const i2 = lines.findIndex((row) => row.includes('#a002'))
		const row1 = lines[i1] as string
		lines[i1] = lines[i2] as string
		lines[i2] = row1
		const externallyReordered = lines.join('\n')
		// 草稿与外部版本顺序相同（创作者没动顺序）只是改了文本。
		const draft = externallyReordered.replace(
			'rin: 灯亮了。 #a001',
			'rin: 灯灭了。 #a001',
		)
		const withMoves = diffSceneEdits(externallyReordered, draft)
		expect(withMoves.edits.some((edit) => edit.kind === 'move')).toBe(false)
		// 顺序真的不同（草稿把 a003 挪到顶）但那是「saved 里就乱序」
		// 之外的创作者移动？——a003 在 saved 与 draft 中相对位置一致
		// 时不发移动；这里有移动说明草稿做了额外的重排，照发不误。
		const moved = draft
			.replace('rin: 走吧。 #a003', '')
			.replace(
				'scene 旧屋\nsource p0001-p0001\n',
				'scene 旧屋\nsource p0001-p0001\nrin: 走吧。 #a003\n',
			)
		const resolved = diffSceneEdits(externallyReordered, moved, {
			excludeMoves: true,
		})
		expect(resolved.blocked).toBe(false)
		// a003 的移动在 saved 视角里也是乱序（LCS 未匹配），被排除。
		expect(resolved.edits.some((edit) => edit.kind === 'move')).toBe(false)
		expect(resolved.edits.some((edit) => edit.kind === 'text')).toBe(true)
	})

	it('blocks drafts that change a stage directive line', () => {
		const draft = scene.replace('@bg room/dusk', '@bg room/day')
		expect(diffSceneEdits(scene, draft).blocked).toBe(true)
	})

	it('blocks drafts that change a sentence id', () => {
		const draft = scene.replace('#a001', '#ffff')
		expect(diffSceneEdits(scene, draft).blocked).toBe(true)
	})

	it('blocks drafts that duplicate a sentence id', () => {
		const draft = scene.replace(
			'rin: 走吧。 #a003',
			'rin: 走吧。 #a003\nrin: 复制。 #a001',
		)
		expect(diffSceneEdits(scene, draft).blocked).toBe(true)
	})

	it('ignores blank-line-only differences', () => {
		const draft = scene.replace(
			'rin: 灯亮了。 #a001\n\n',
			'rin: 灯亮了。 #a001\n\n\n',
		)
		const { edits, blocked } = diffSceneEdits(scene, draft)
		expect(blocked).toBe(false)
		expect(edits).toEqual([])
	})

	it('combines text + insert + delete in one batch', () => {
		const draft = scene
			.replace('rin: 灯亮了。 #a001', 'rin: 灯灭了。 #a001\n: 插入一句。')
			.replace(': 旁白一句。 #a002\n', '')
		const { edits, blocked } = diffSceneEdits(scene, draft)
		expect(blocked).toBe(false)
		const kinds = edits.map((edit) => edit.kind).sort()
		expect(kinds).toEqual(['delete', 'insert', 'text'])
	})
})
