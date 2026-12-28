import { formatVersion } from '@novelive/format/model'
import { expect, it } from 'vitest'
import type { CommandInput } from '../../../packages/creator/src/contract'
import { screenDraft } from '../../../packages/creator/src/crew/tools/art/screening'
import type { DomainProject } from '../../../packages/creator/src/domain/project'
import {
	type VisibleChange,
	type VisibleDecision,
	type VoiceOff,
	visibleLineKeys,
} from '../../../packages/creator/src/domain/screening/visible'
import { replayScenario } from '../../fixtures/crew-decisions'
import { chapterId, workId } from '../../fixtures/v8-k6'

type Draft = CommandInput<'screening.check'>
const sceneId = '00000001'
function draft(...bodies: string[]): Draft {
	const paragraphIds = bodies.map((_, i) => `p000${i + 1}`)
	return {
		workId,
		chapterId,
		speakerNames: { ada: '阿妲', bob: '鲍勃' },
		customMarks: [],
		paragraphIds,
		scenes: bodies.map((body, i) => ({
			sceneId: `0000000${i + 1}`,
			nvs: `scene 等待\nsource ${paragraphIds[i]}-${paragraphIds[i]}\n\n${body}\n`,
		})),
		registry: {
			formatVersion,
			entries: [
				'hall/day',
				'hall/night',
				'ada/coat/neutral',
				'ada/coat/raised',
				'bob/coat/neutral',
				'cg-door',
			].map((id) => ({
				id,
				status: 'drawn',
				aliases: [],
				path: `${id}.webp`,
				type: id.startsWith('hall/')
					? 'location'
					: id === 'cg-door'
						? 'cg'
						: id.endsWith('raised')
							? 'expression'
							: 'character',
			})),
		},
	}
}

function record(
	project: DomainProject,
	input: Draft,
	changes: VisibleChange[],
	decisions: VisibleDecision[],
	offscreen: VoiceOff[] = [],
) {
	const scenes = input.scenes.map(({ sceneId, nvs }) => ({
		sceneId,
		lineKeys: visibleLineKeys(nvs),
		decisions: decisions.filter((d) => d.sceneId === sceneId),
		offscreen: offscreen.filter((d) => d.sceneId === sceneId),
	}))
	const visibleChanges = changes.map((fact) => ({
		...fact,
		lineKey: scenes.find((s) => s.sceneId === fact.sceneId)?.lineKeys[
			fact.lineId
		],
	}))
	for (const role of ['reviewer', 'director'] as const) {
		const { sessionId } = project.store.createSession({
			workId,
			role,
			anchorKind: 'chapter',
			anchorId: chapterId,
			title: role,
			origin: 'pipeline',
		})
		project.store.appendSessionEntry({
			sessionId,
			kind: 'tool',
			actor: role,
			content: {
				message: {
					role: 'toolResult',
					isError: false,
					toolName: role === 'reviewer' ? 'review_submit' : 'art_direct',
					details:
						role === 'reviewer'
							? { chapterId, ok: true, record: { chapterId, visibleChanges } }
							: { chapterId, scenes },
				},
			},
		})
	}
}

it('用真实前拍核对同号选段，不把推镜、重设、遮挡或无关通道算作换景；草稿改动即时生效', () =>
	replayScenario(async (h, project) => {
		const input = draft(
			'@bg hall/day none\n: 大厅。 #0002',
			': 夜幕降临。 #0002\n: 等候。 #0003\n: 仍在等。 #0004\n: 门开了。 #0005',
		)
		const scene = input.scenes[1]
		const cue = { sceneId: scene.sceneId, lineId: '0002' }
		record(
			project,
			input,
			[
				{ ...cue, change: '大厅入夜' },
				{ ...cue, lineId: '0005', change: '门开了' },
			],
			[{ ...cue, mode: 'background' }],
		)
		const states = async () =>
			(await h.call('screening.check', input)).findings.filter(
				(f) => f.kind === 'state',
			)
		const full = await states()
		expect(full.map((f) => [f.sceneId, f.from])).toEqual([
			[scene.sceneId, '0002'],
			[scene.sceneId, '0005'],
		])
		input.range = { sceneId: scene.sceneId, from: '0002', through: '0002' }
		expect(await states()).toMatchObject([
			{
				key: full[0].key,
				subject: '大厅入夜',
				through: '0002',
				context: [{ sceneId }, { sceneId: scene.sceneId }, { lineId: '0003' }],
			},
		])
		const original = scene.nvs
		for (const action of [
			'@zoom 1.3',
			'@bg hall/day none',
			'@filter brightness value 0.5',
			'@show ada/coat/neutral center',
			'@bg hall/night none\n@cg cg-door',
			'@bg hall/night none\n@filter brightness value 0',
			'@bg hall/night none\n@bg hall/day none',
		]) {
			scene.nvs = original.replace(': 夜', `${action}\n: 夜`)
			expect(await states(), action).toHaveLength(1)
		}
		scene.nvs = original.replace(': 夜', '@bg hall/night none\n: 夜')
		expect(await states()).toEqual([])
		input.registry.entries[1].path = input.registry.entries[0].path
		expect(await states()).toHaveLength(1)
		scene.nvs = original.replace('夜幕降临', '天光仍在')
		expect(await states()).toEqual([])
		expect(h.requests).toEqual([])
	}))

it('只给取景内的实图调光，亮度降为零也算熄灯', () =>
	replayScenario(async (_h, project) => {
		const input = draft(`@show ada/coat/neutral right
@zoom 2 left
: 她在等。 #0001
@filter brightness value 0.5
: 灯暗了。 #0002`)
		const cue = { sceneId, lineId: '0002' }
		record(
			project,
			input,
			[{ ...cue, change: '灯暗' }],
			[{ ...cue, mode: 'light' }],
		)
		const states = () =>
			screenDraft(input, project).findings.filter((f) => f.kind === 'state')
		expect(states()).toMatchObject([{ from: '0002' }])
		const scene = input.scenes[0]
		scene.nvs = scene.nvs.replace('value 0.5', 'value 0')
		expect(states()).toMatchObject([{ from: '0002' }])
		scene.nvs = scene.nvs.replace('2 left', '2 right')
		expect(states()).toEqual([])
	}))

it('只认对应的姿势、校色、插画、离场和有理由的留白，不误报安静句', () =>
	replayScenario(async (_h, project) => {
		const input = draft(`@bg hall/day none
@show ada/coat/neutral center
: 两人静等。 #0001
@face ada/coat/raised
: 她举手。 #0002
@filter brightness value 0.5
: 灯暗了。 #0003
@hide ada
: 她走了。 #0004
@cg cg-door
: 门链落下。 #0005
: 门后的脚步远去。 #0006`)
		const changes = ['举手', '灯暗', '离场', '门链落下', '脚步远去'].map(
			(change, i) => ({ sceneId, lineId: `000${i + 2}`, change }),
		)
		record(project, input, changes, [
			{ ...changes[0], mode: 'pose', target: 'ada' },
			{ ...changes[1], mode: 'light' },
			{ ...changes[2], mode: 'exit', target: 'ada' },
			{ ...changes[3], mode: 'cg' },
			{ ...changes[4], mode: 'text', reason: '声音来自门外，门内画面不变。' },
		])
		const states = () =>
			screenDraft(input, project)
				.findings.filter((f) => f.kind === 'state')
				.map((f) => f.from)
		expect(states()).toEqual([])
		const original = input.scenes[0].nvs
		input.scenes[0].nvs = original.replace(
			'@face',
			'@zoom 4 target left\n@face',
		)
		expect(states()).toEqual(['0002', '0004'])
		input.scenes[0].nvs = original.replace('@hide ada', '@zoom 4 target left')
		expect(states()).toEqual(['0004'])
		input.scenes[0].nvs = original.replace('@hide ada', '@cg cg-door')
		expect(states()).toEqual(['0004', '0005'])
		input.scenes[0].nvs = original
			.replace('@face ada/coat/raised', '@show bob/coat/neutral left')
			.replace('value 0.5', 'value 1')
			.replace('@hide ada', '@hide bob')
			.replace('@cg cg-door', '@camera reset')
		expect(states()).toEqual(['0002', '0003', '0004', '0005'])
	}))

it('换景与两人登场逐项核对，一人提前或两项都失败只提醒一次', () =>
	replayScenario(async (h, project) => {
		const input = draft(`@bg hall/day none
: 厅中无人。 #0001
@bg hall/night none
@show ada/coat/neutral left
@show bob/coat/neutral right
: 入夜，两人走进大厅。 #0002`)
		const cue = { sceneId, lineId: '0002' }
		const change = '入夜，两人进门'
		record(
			project,
			input,
			[{ ...cue, change, entrants: ['ada', 'bob'] }],
			[{ ...cue, mode: 'background' }],
		)
		const scene = input.scenes[0]
		const original = scene.nvs
		const issues = async (nvs: string) => {
			scene.nvs = nvs
			return (await h.call('screening.check', input)).findings.filter((f) =>
				['state', 'away', 'misattributed'].includes(f.kind),
			)
		}
		expect(await issues(original)).toEqual([])
		const show = '@show bob/coat/neutral right\n'
		const missing = original.replace(show, '')
		expect(await issues(missing)).toMatchObject([
			{ kind: 'misattributed', subject: '鲍勃', from: cue.lineId },
		])
		const early = missing.replace(': 厅中', `${show}: 厅中`)
		for (const nvs of [early, early.replace('hall/night', 'hall/day')])
			expect(await issues(nvs)).toMatchObject([
				{ kind: 'state', subject: change, from: cue.lineId },
			])
	}))

it('只豁免确实在画外的人，改稿后任一登场者提前入画都要提醒', () =>
	replayScenario(async (_h, project) => {
		const input = draft(`@bg hall/day none
: 厅中无人。 #0001
@bg hall/night none
@show ada/coat/neutral left
: 入夜，阿妲进门，门外传来鲍勃的声音。 #0002`)
		const cue = { sceneId, lineId: '0002' }
		const change = '入夜，两人到达'
		record(
			project,
			input,
			[{ ...cue, change, entrants: ['ada', 'bob'] }],
			[{ ...cue, mode: 'background' }],
			[{ ...cue, characterId: 'bob' }],
		)
		const issues = () =>
			screenDraft(input, project).findings.filter((f) =>
				['state', 'away', 'misattributed'].includes(f.kind),
			)
		expect(issues()).toEqual([])
		const scene = input.scenes[0]
		const original = scene.nvs
		scene.nvs = original.replace(
			': 厅中',
			'@show bob/coat/neutral right\n: 厅中',
		)
		expect(issues()).toMatchObject([
			{ kind: 'state', subject: change, from: cue.lineId },
		])
		const show = '@show ada/coat/neutral left\n'
		scene.nvs = original.replace(show, '').replace(': 厅中', `${show}: 厅中`)
		expect(issues()).toMatchObject([
			{ kind: 'state', subject: change, from: cue.lineId },
		])
	}))

it('已清场的登场只留缺席线索，但同句另约定的换景仍要兑现', () =>
	replayScenario(async (_h, project) => {
		const input = draft(`@bg hall/day none
@show ada/coat/neutral center
: 阿妲等着。 #0001
@hide ada
: 鲍勃走进来。 #0002
: 夜色中阿妲回来了。 #0003`)
		const arrival = { sceneId, lineId: '0002' }
		const night = { sceneId, lineId: '0003' }
		record(
			project,
			input,
			[
				{ ...arrival, entrants: ['bob'], change: '鲍勃进门' },
				{ ...night, entrants: ['ada'], change: '入夜，阿妲回来' },
			],
			[
				{ ...arrival, mode: 'enter', target: 'bob' },
				{ ...night, mode: 'background' },
			],
		)
		const findings = screenDraft(input, project).findings.filter((f) =>
			['misattributed', 'away', 'state'].includes(f.kind),
		)
		expect(findings).toMatchObject([
			{ kind: 'away', from: '0002', subject: 'bob' },
			{ kind: 'away', from: '0003', subject: 'ada' },
			{ kind: 'state', from: '0003', subject: '入夜，阿妲回来' },
		])
	}))

it('占位插画遮住下层人物和换景，但不把登记人物当成画中人', () =>
	replayScenario(async (_h, project) => {
		const input = draft(`@bg hall/day none
@show ada/coat/neutral center
: 阿妲在等。 #0001
@bg hall/night none
@cg cg-door
bob: 天黑了。 #0002`)
		const cg = input.registry.entries[5]
		cg.status = 'placeholder'
		cg.depicts = { characters: ['bob'] }
		const cue = { sceneId, lineId: '0002' }
		record(
			project,
			input,
			[{ ...cue, change: '入夜' }],
			[{ ...cue, mode: 'background' }],
		)
		const issues = () =>
			screenDraft(input, project).findings.filter((f) =>
				['misattributed', 'away', 'state'].includes(f.kind),
			)
		expect(issues()).toMatchObject([
			{ kind: 'away', subject: 'bob' },
			{ kind: 'state', subject: '入夜' },
		])
		cg.path = 'editor/unavailable/door.webp'
		expect(issues()).toMatchObject([
			{ kind: 'misattributed', visibleNames: ['阿妲'] },
		])
	}))

it('失败表情沿用同一人真实立绘时仍可认人，但原图回退不算举手', () =>
	replayScenario(async (_h, project) => {
		const input = draft(`@show ada/coat/neutral center
@show bob/coat/neutral left
: 两人等着。 #0001
@face ada/coat/raised
ada: 我举手。 #0002`)
		const [, , ada, expression, bob] = input.registry.entries
		expression.status = 'placeholder'
		expression.path = ada.path = 'editor/ada.webp'
		const cue = { sceneId, lineId: '0002' }
		record(
			project,
			input,
			[{ ...cue, change: '阿妲举手' }],
			[{ ...cue, mode: 'pose', target: 'ada' }],
		)
		const issues = () =>
			screenDraft(input, project).findings.filter((f) =>
				['misattributed', 'away', 'state'].includes(f.kind),
			)
		expect(issues()).toMatchObject([{ kind: 'state', subject: '阿妲举手' }])
		expression.path = bob.path
		expect(issues()).toMatchObject([
			{ kind: 'misattributed', visibleNames: ['鲍勃'] },
			{ kind: 'state' },
		])
	}))
it('错认风险逐句报告在场者和新来者，不重复缺席线索，也不跨句沿用画外音', () =>
	replayScenario(async (h, project) => {
		const input = draft(`@bg hall/day none
@show ada/coat/neutral center
: 阿妲和鲍勃一起进门。 #0001
bob: 你好。 #0002
bob: 有人吗？ #0003
@hide ada
bob: 等等。 #0004`)
		const cue = { sceneId, lineId: '0001' }
		record(
			project,
			input,
			[{ ...cue, change: '两人进门', entrants: ['ada', 'bob'] }],
			[{ ...cue, mode: 'enter', target: 'ada' }],
			[{ sceneId, lineId: '0002', characterId: 'bob' }],
		)
		const issues = async () =>
			(await h.call('screening.check', input)).findings.filter((f) =>
				['misattributed', 'away', 'state'].includes(f.kind),
			)
		expect(await issues()).toMatchObject([
			{
				kind: 'misattributed',
				subject: '鲍勃',
				visibleNames: ['阿妲'],
				entrant: true,
				from: '0001',
				through: '0001',
			},
			{
				kind: 'misattributed',
				subject: '鲍勃',
				visibleNames: ['阿妲'],
				from: '0003',
			},
			{ kind: 'away', subject: 'bob', from: '0004' },
		])
		input.scenes[0].nvs = input.scenes[0].nvs.replace(
			': 阿妲',
			'@show bob/coat/neutral right\n: 阿妲',
		)
		expect(await issues()).toEqual([])
	}))
