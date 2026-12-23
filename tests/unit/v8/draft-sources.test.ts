import { expect, it } from 'vitest'
import {
	alignDraftSources,
	mergeDraftScenes,
	withoutReplay,
	withoutSectionMarks,
} from '../../../packages/creator/src/crew/roles/writer-flow'

const ids = Array.from(
	{ length: 100 },
	(_, i) => `p${String(i + 1).padStart(4, '0')}`,
)
const scene = (from: number, to: number, text = '正文') =>
	`scene ${text}\nsource ${ids[from - 1]}-${ids[to - 1]}\n\n: ${text}\n`
const sources = (scenes: readonly string[]) =>
	scenes.map((s) => s.split('\n')[1])

it('相邻场次的段号重叠或差几段时直接对齐，不让编剧重写整章', () => {
	const aligned = alignDraftSources(
		[scene(3, 40), scene(31, 60), scene(64, 97)],
		ids,
	)
	expect(aligned?.missing).toEqual([])
	expect(sources(aligned?.scenes ?? [])).toEqual([
		'source p0001-p0030',
		'source p0031-p0063',
		'source p0064-p0100',
	])
})

it('成片漏写时只补漏掉的范围，补回后与已写的场次接上', () => {
	const first = alignDraftSources([scene(1, 30), scene(61, 100)], ids)
	expect(first?.missing).toEqual(['p0031-p0060'])
	const merged = mergeDraftScenes(first?.scenes ?? [], [scene(31, 60)], ids)
	const again = alignDraftSources(merged, ids)
	expect(again?.missing).toEqual([])
	expect(again?.scenes).toHaveLength(3)
	expect(alignDraftSources([scene(50, 60), scene(1, 49)], ids)).toBeUndefined()
})

it('出处标短了但正文写到了后面时只改标签，不要求补写重复的场', () => {
	const texts = ids.map((id, i) =>
		i % 2 ? `「这是${id}里独有的一句对白${id}」` : `${id}的旁白，写着${id}。`,
	)
	const written = `scene 交涉\nsource p0001-p0030\n\n${texts
		.slice(0, 60)
		.map((text) => `: ${text.replace(/[「」]/g, '')}`)
		.join('\n')}\n`
	const aligned = alignDraftSources([written, scene(61, 100)], ids, texts)
	expect(aligned?.missing).toEqual([])
	expect(sources(aligned?.scenes ?? [])).toEqual([
		'source p0001-p0060',
		'source p0061-p0100',
	])
})

it('开头把上一章结尾又演一遍的场丢掉，原文从头算起，不要求补写', () => {
	const old = [
		'世界正在火里走向终结。',
		'我只剩下这个容身之处了。',
		'此后她每天都在为此赎罪。',
	]
	const texts = ids.map((id) => `${id}的旁白，写着${id}。`)
	const replay = `scene 重复\nsource p0001-p0013\n\n${old.map((t) => `: ${t}`).join('\n')}\n`
	const opening = `scene 客房\nsource p0014-p0100\n\n${texts.map((t) => `: ${t}`).join('\n')}\n`
	const kept = withoutReplay(
		[replay, opening],
		old.map((t) => `: ${t} #aaaa`).join('\n'),
	)
	expect(kept).toEqual([opening])
	const aligned = alignDraftSources(kept, ids, texts)
	expect(aligned?.missing).toEqual([])
	expect(sources(aligned?.scenes ?? [])).toEqual(['source p0001-p0100'])
})

it('小节号和分隔花纹不当旁白，带说话人的数字和正文留下', () => {
	const head = 'scene 清晨\nsource p0001-p0009\n\n'
	expect(
		withoutSectionMarks(
			`${head}: 1\n: 昴醒了。\n: ◇ ◇ ◇\nsubaru: 3\n: 12 点的钟响了。\n: ２`,
		),
	).toBe(`${head}: 昴醒了。\nsubaru: 3\n: 12 点的钟响了。\n`)
})
