import { describe, expect, it } from 'vitest'
import {
	hooksPrompt,
	introduce,
	parseStoryLine,
	recall,
	sourceLines,
	storyMessages,
	turnPrompt,
	viewPrompt,
} from '../../../packages/creator/src/domain/story'
import {
	newRun,
	record,
	remember,
	rewind,
} from '../../../packages/ui/src/features/story/run'

const vocabulary = {
	me: { id: 'subaru', name: '菜月昴' },
	cast: [
		{ id: 'subaru', name: '菜月昴', faces: ['neutral'], portrait: true },
		{
			id: 'emilia',
			name: '爱蜜莉雅',
			alias: '银发少女',
			faces: ['neutral', 'smile'],
			portrait: true,
		},
	],
	backgrounds: new Set(['alley/day']),
	cgs: new Set<string>(),
}
const parse = (line: string) => parseStoryLine(line, vocabulary)

describe('互动故事', () => {
	it('模型不能替玩家说话', () => {
		expect(parse('菜月昴：我投降。')).toEqual([])
		expect(parse('我：好吧')).toEqual([])
	})

	it('没报过姓名的人保留称呼，仍认得是谁', () => {
		expect(parse('银发少女（皱眉）：「你是谁？」')).toEqual([
			{
				type: 'say',
				characterId: 'emilia',
				name: '银发少女',
				text: '你是谁？',
			},
		])
	})

	it('报出名字以后改用新名字；没报之前写了真名也只显示称呼', () => {
		const v = {
			...vocabulary,
			cast: vocabulary.cast.map((c) =>
				c.alias ? { ...c, aliases: ['莎缇拉', c.alias] } : { ...c },
			),
		}
		const shown = (line: string) => {
			const [step] = parseStoryLine(line, v)
			return step?.type === 'say' ? step.name : undefined
		}
		expect(shown('爱蜜莉雅：等等。')).toBe('银发少女')
		introduce(v, { text: '莎缇拉是谁？' })
		introduce(v, { name: '帕克', text: '莎缇拉可不是好名字。' })
		expect(shown('银发少女：嗯。')).toBe('银发少女')
		introduce(v, { name: '银发少女', text: '我叫……莎缇拉。' })
		expect(shown('银发少女：嗯。')).toBe('莎缇拉')
		introduce(v, { name: '帕克', text: '爱蜜莉雅，该走了。' })
		expect(shown('莎缇拉：好。')).toBe('莎缇拉')
		for (const text of [
			'我是爱蜜莉雅吗？',
			'如果我是爱蜜莉雅。',
			'我是爱蜜莉雅的妹妹。',
			'他说“我是爱蜜莉雅。”',
			'他说“别怕，我叫爱蜜莉雅。”',
		]) {
			introduce(v, { name: '莎缇拉', text })
			expect(shown('莎缇拉：嗯。')).toBe('莎缇拉')
		}
		introduce(v, { name: '莎缇拉', text: '没错，我就是爱蜜莉雅。' })
		expect(shown('莎缇拉：好。')).toBe('爱蜜莉雅')
	})

	it('早就报过的名字，过了很久也不退回初见的叫法', () => {
		const v = structuredClone(vocabulary)
		Object.assign(v.cast[1], { aliases: ['银发少女'] })
		recall(v, [{ id: 'emilia', name: '爱蜜莉雅', audience: ['me', 'emilia'] }])
		expect(parseStoryLine('银发少女：走吧。', v)).toMatchObject([
			{ type: 'say', name: '爱蜜莉雅' },
		])
	})

	it('不强改旁白人称或引语', () => {
		expect(parse('旁白：他朝你走来，喊道：“你站住！”')).toEqual([
			{ type: 'say', text: '他朝你走来，喊道：“你站住！”' },
		])
	})

	it('原作和开场只投影名牌，保留原句，不借未来台词或内心话提前认人', () => {
		const line = { speaker: 'emilia', narration: false, inner: false }
		const scene = {
			sceneId: 'abcd1234',
			chapterId: 'one',
			title: '',
			opening: { sprites: [] },
			lines: [
				{ ...line, id: '0001', text: '你听说过爱蜜莉雅吗？' },
				{ ...line, id: '0002', inner: true, text: '我的秘密。' },
				{ ...line, id: '0003', narration: true, text: '你看了看她。' },
				{ ...line, id: '0004', text: '我是爱蜜莉雅。' },
				{ ...line, id: '0005', narration: true, text: '她微笑。' },
			],
		}
		const rows = sourceLines(scene, vocabulary.cast)
		const view = viewPrompt(rows, { name: '过客' }, '中文')
		expect(view).toContain('0001|银发少女|你听说过爱蜜莉雅吗？')
		expect(view).toContain('0003|旁白|你看了看她。')
		expect(view).toContain('0004|爱蜜莉雅|我是爱蜜莉雅。')
		expect(rows[1].labels?.get('emilia')).toBe('银发少女')
		expect(rows[3].labels?.get('emilia')).toBe('爱蜜莉雅')
		const hook = hooksPrompt(vocabulary.cast, [scene], '中文')
		expect(hook).toContain('银发少女：你听说过爱蜜莉雅吗？')
		expect(view + hook).not.toContain('我的秘密。')
	})
	it('同一个人纠缠满五轮才催着了结，换了人重新算', () => {
		const now = { cast: [], facts: [], items: [], people: [], called: [] }
		const role = { name: '菜月昴' }
		const round = (name: string) => [
			{ me: true as const, text: '让开！' },
			{ name, text: '休想。' },
		]
		const last = (names: string[]) =>
			storyMessages(
				role,
				[...names.flatMap(round), { me: true, text: '再来！' }],
				now,
			).at(-1)?.content
		expect(last(Array(5).fill('大块头'))).toContain('大块头已经来回了 5 轮')
		expect(last(Array(4).fill('大块头'))).not.toContain('来回')
		expect(last([...Array(5).fill('大块头'), '老妇'])).not.toContain('来回')
	})

	it('时地和处境接着交给模型，演员不能收到作者资料和角色真名', () => {
		const role = { name: '菜月昴' }
		const said = storyMessages(role, [{ me: true, text: '走吧。' }], {
			where: '清晨 · 庭院',
			self: '右手刚包扎好',
			cast: [],
			facts: [],
			items: [],
			people: [],
			called: [],
		}).at(-1)?.content
		expect(said).toContain('时地：清晨 · 庭院')
		expect(said).toContain('我的处境：右手刚包扎好')
		const prompt = turnPrompt({
			vocabulary,
			actors: ['emilia'],
			language: '中文',
		})
		expect(prompt).toContain('银发少女')
		expect(prompt).not.toMatch(/爱蜜莉雅|emilia|前几卷|subaru/)
	})

	it('记录粘在旁白后面也拆得开', () => {
		expect(parse('旁白：她逼近一步。#时地 夜晚 · 仓库')).toEqual([
			{ type: 'say', text: '她逼近一步。' },
			{ type: 'where', text: '夜晚 · 仓库' },
		])
	})

	it('不存在的素材和表情不上台', () => {
		// 没画过的地方收起旧背景；只是时段没画过就用同一处的另一张。
		expect(parse('@bg castle/night')).toEqual([{ type: 'bg', assetId: null }])
		expect(parse('@bg alley/night')).toEqual([
			{ type: 'bg', assetId: 'alley/day' },
		])
		expect(parse('@face emilia angry')).toEqual([])
		expect(parse('@face 银发少女 smile')).toEqual([
			{ type: 'face', characterId: 'emilia', face: 'smile' },
		])
	})

	it('没有事件编号的记事不能按文字相似度合并', () => {
		const facts = ['塑料袋及部分食物散落', '昴把徽章交给菲鲁特']
		remember(facts, '我的塑料袋及部分食物散落在地')
		remember(facts, '昴把徽章交给爱蜜莉雅')
		expect(facts).toEqual([
			'塑料袋及部分食物散落',
			'昴把徽章交给菲鲁特',
			'我的塑料袋及部分食物散落在地',
			'昴把徽章交给爱蜜莉雅',
		])
	})

	it('回到自己说话之前，恢复当时的记事，原来那条不变', () => {
		const run = newRun(
			{ characterId: 'subaru', name: '菜月昴' },
			{ chapterId: 'ch1', sceneId: 's1' },
		)
		const { state } = run
		const cursor = { chapterId: 'ch1', sceneId: 's1', beat: 1 }
		record(state, { text: '混混逼近。', cursor })
		state.anchor = { chapterId: 'ch1', sceneId: 's1' }
		state.divergedAt = 1
		record(state, { me: true, name: '菜月昴', text: '快跑！' })
		state.memo.facts.push('我喊了人')
		record(state, { text: '有人回头。' })

		const back = rewind(run, 1)
		expect(back.runId).not.toBe(run.runId)
		expect(back.state).toMatchObject({ cursor, memo: { facts: [] } })
		expect(back.state.beats).toHaveLength(1)
		expect(back.state.anchor).toBeUndefined()
		expect(state.beats).toHaveLength(3)
	})
})
