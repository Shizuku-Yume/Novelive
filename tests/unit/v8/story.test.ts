import { describe, expect, it } from 'vitest'
import {
	introduce,
	parseStoryLine,
	recall,
	storyMessages,
	turnPrompt,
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
		expect(shown('莎缇拉：好。')).toBe('爱蜜莉雅')
	})

	it('早就报过的名字，过了很久也不退回初见的叫法', () => {
		const v = structuredClone(vocabulary)
		Object.assign(v.cast[1], { aliases: ['银发少女'] })
		recall(v, ['爱蜜莉雅'])
		expect(parseStoryLine('银发少女：走吧。', v)).toMatchObject([
			{ type: 'say', name: '爱蜜莉雅' },
		])
	})

	it('旁白里的“你”是我，引号里别人的话不动', () => {
		expect(parse('旁白：他朝你走来，喊道：“你站住！”')).toEqual([
			{ type: 'say', text: '他朝我走来，喊道：“你站住！”' },
		])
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

	it('时地和处境接着交给模型，前卷的事标明早已了结', () => {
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
		const prompt = (earlier: string) =>
			turnPrompt({
				world: {
					title: '续作',
					overview: '',
					entries: [],
					scenes: [],
					bible: { character: [], relation: [] },
				} as unknown as Parameters<typeof turnPrompt>[0]['world'],
				earlier,
				hooks: new Map(),
				vocabulary: {
					...vocabulary,
					cast: [],
					backgrounds: new Set(),
				},
				cgs: new Map(),
				role,
				anchor: { chapterId: 'ch1', sceneId: 's1' },
				chapterId: 'ch1',
				recent: '',
				language: '中文',
			})
		expect(prompt('- 徽章已经找回。')).toMatch(/# 前几卷.*\n- 徽章已经找回。/)
		expect(prompt('')).not.toContain('# 前几卷')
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

	it('换个说法重提旧事只留一条，不同的事都留下', () => {
		const facts = ['塑料袋及部分食物散落', '昴把徽章交给菲鲁特']
		remember(facts, '我的塑料袋及部分食物散落在地')
		remember(facts, '昴把徽章交给爱蜜莉雅')
		expect(facts).toEqual([
			'我的塑料袋及部分食物散落在地',
			'昴把徽章交给菲鲁特',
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
