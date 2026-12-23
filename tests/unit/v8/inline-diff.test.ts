import { expect, it } from 'vitest'
import { diffLines, inlineDiff } from '../../../packages/ui/src/format/diff'

it('长段里改几个字：只留改动前后，字段名不丢；整段重写时不混排', () => {
	const old =
		'赃物库\n描述：贫民窟最深处的大型仓库，原为旅馆改建，一楼有酒吧柜台，采木牌与口令管理，是罗姆爷的销赃据点，也是本卷决战之地。'
	const lines = diffLines(inlineDiff(old, `${old}门口挂着一盏油灯。`) ?? [])
	expect(lines[0]).toEqual([{ kind: 'same', text: '赃物库' }])
	expect(lines[1][0].text).toMatch(/^描述：…….*本卷决战之地。$/)
	expect(lines[1][1]).toEqual({ kind: 'added', text: '门口挂着一盏油灯。' })

	const parts =
		inlineDiff(
			'原为日本17岁高中生，握力很大',
			'十七岁，原为日本高中生，握力很大',
		) ?? []
	const side = (skip: string) =>
		parts
			.filter((p) => p.kind !== skip)
			.map((p) => p.text)
			.join('')
	expect(side('added')).toBe('原为日本17岁高中生，握力很大')
	expect(side('removed')).toBe('十七岁，原为日本高中生，握力很大')
	expect(inlineDiff('夜里下着小雨，街上没有人', '他推门进来，把伞放下')).toBe(
		undefined,
	)
})
