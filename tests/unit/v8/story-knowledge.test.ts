import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import type {
	StoryBeat,
	StoryNow,
	StoryStep,
} from '../../../packages/creator/src/contract/story'
import {
	dueActors,
	listRuns,
	parseStoryLine,
	performTurn,
	perspective,
	readRun,
	StoryShelf,
	type StoryVocabulary,
	saveRun,
} from '../../../packages/creator/src/domain/story'
import { recap } from '../../../packages/ui/src/features/story/history'
import {
	applyStoryEvent,
	newRun,
	record,
	rewind,
	told,
} from '../../../packages/ui/src/features/story/run'

const role = { name: '过客' }
function vocabulary(): StoryVocabulary {
	return {
		me: role,
		cast: [
			{
				id: 'alice',
				handle: 'P1',
				name: '爱丽丝',
				alias: '少女',
				faces: [],
				portrait: true,
			},
			{
				id: 'bob',
				handle: 'P2',
				name: '鲍勃',
				alias: '船长',
				faces: [],
				portrait: true,
			},
		],
		backgrounds: new Set(),
		cgs: new Set(),
	}
}
function scene() {
	const run = newRun(role, { chapterId: 'dawn', sceneId: '00110011' })
	const { state } = run
	const apply = (step: StoryStep) => applyStoryEvent(state, step, role)
	apply({ type: 'present', characterIds: ['alice', 'bob'] })
	const event = (line: string) => {
		for (const step of parseStoryLine(`#事 ${line}`, vocabulary())) apply(step)
	}
	return { run, state, apply, event }
}
function performance(
	beats: StoryBeat[],
	now: StoryNow,
	reply: string,
	prefix?: StoryBeat[],
	repair?: string,
) {
	const requests: string[] = []
	const steps: StoryStep[] = []
	const done = performTurn({
		vocabulary: vocabulary(),
		beats,
		now,
		role,
		prefix,
		language: '中文',
		emit: (s) => steps.push(s),
		async ask(system, messages, onLine) {
			requests.push(JSON.stringify([system, messages]))
			if (requests.length === 2 && repair) return onLine(repair)
			for (const line of reply.split('\n')) onLine(line)
		},
	})
	return { requests, steps, done }
}

describe('一条线上的证据', () => {
	it('列出旧走法时丢弃私密预览，不改写存档或回放', async () => {
		const root = await mkdtemp(join(tmpdir(), 'story-preview-'))
		try {
			const shelf = new StoryShelf(root, 'book')
			const { run, state } = scene()
			record(state, { text: '去渡口。', me: true })
			record(state, { text: '到了。' })
			record(state, { text: '密语', me: true, private: true })
			record(state, { text: '私下回复', private: true })
			record(state, { text: '没说出口', inner: true })
			const saved = {
				...run,
				title: '渡口',
				last: '密语',
				diverged: true,
				updatedAt: 1,
			}
			await saveRun(shelf, saved)
			expect((await listRuns(shelf))[0].last).toBe('去渡口。')
			expect(await readRun(shelf, run.runId)).toEqual(saved)
			await saveRun(shelf, { ...saved, diverged: false, last: '没说出口' })
			expect((await listRuns(shelf))[0].last).toBe('到了。')
			state.beats.splice(0, 2)
			await saveRun(shelf, saved)
			expect((await listRuns(shelf))[0].last).toBe('')
		} finally {
			await rm(root, { recursive: true, force: true })
		}
	})
	it('玩家报出约见人的名字不等于指认在场者，私语仍只给听众', async () => {
		const { run, state } = scene()
		record(state, {
			me: true,
			text: '我要找鲍勃。',
			private: true,
			audience: ['me', 'alice'],
		})
		record(state, { me: true, text: '我和爱丽丝有约。' })
		const { beats, now } = told(run, (id) => id)
		const turn = performance(beats, now, 'P1：她认识你吗？\n#可以 等待')
		await turn.done
		expect(turn.requests[0]).toContain('我和爱丽丝有约。')
		expect(turn.requests[0]).not.toMatch(/我和少女有约|鲍勃/)
		expect(turn.steps[0]).toMatchObject({ characterId: 'alice', name: '少女' })
	})
	it('第二轮的亲历记录保留玩家提到的约见人，不把在场少女当成她', async () => {
		const { run, state, apply } = scene()
		record(state, { me: true, text: '我和爱丽丝有约。' })
		const first = told(run, (id) => id)
		const heard = performance(
			first.beats,
			first.now,
			'P1：我不是爱丽丝。你和爱丽丝约在几点？\n#事 meeting|rumor|P1|me,P1,P2|me|-|我和爱丽丝有约。\n#事 no|denial|P1|me,P1,P2|-|-|少女否认自己是爱丽丝。\n#事 walk|witness|P1|me,P1,P2|-|-|爱丽丝走上前。\n#可以 等待',
			undefined,
			'少女走上前。',
		)
		await heard.done
		expect(heard.requests).toHaveLength(2)
		expect(heard.requests[1]).toContain('爱丽丝走上前。')
		expect(heard.requests[1]).not.toContain('我和爱丽丝有约。')
		for (const step of heard.steps) {
			if (step.type === 'say') record(state, step)
			else apply(step)
		}
		record(state, { me: true, text: '十点。' })
		const next = told(run, (id) => id)
		const reply = performance(
			next.beats,
			next.now,
			'P1：还有五分钟。\n#可以 等待',
		)
		await reply.done
		const prompt = reply.requests.join('\n')
		expect(prompt).toContain('meeting rumor P1 ← me：我和爱丽丝有约。')
		expect(prompt).toContain('我不是爱丽丝。你和爱丽丝约在几点？')
		expect(prompt).toContain('少女否认自己是爱丽丝。')
		expect(prompt).toContain('少女走上前。')
		expect(prompt).not.toContain('爱丽丝走上前。')
		expect(prompt).not.toContain('我和少女有约')
		expect(reply.steps.find((s) => s.type === 'say')).toMatchObject({
			name: '少女',
			characterId: 'alice',
		})
	})
	it('听过的名字不是秘密，原话、转述、意向与结局都不指认现场人物', async () => {
		const { run, state } = scene()
		record(state, { me: true, text: '我和爱丽丝有约。' })
		const { beats, now } = told(run, (id) => id)
		const turn = performance(
			beats,
			now,
			[
				'P1：我不是爱丽丝。',
				'旁白：她重复道：“我和爱丽丝有约。”',
				'#标 在约定地点等爱丽丝，并应付少女的盘问',
				'#可以 等爱丽丝|听说过爱丽丝吗？',
				'#完 爱丽丝是否来过仍无确证',
			].join('\n'),
			undefined,
			'[保留原句]',
		)
		await turn.done
		expect(turn.requests).toHaveLength(2)
		expect(turn.requests[1]).toContain('爱丽丝是否来过仍无确证')
		expect(turn.requests[1]).not.toContain('我和爱丽丝有约')
		expect(turn.steps).toEqual([
			{
				type: 'say',
				characterId: 'alice',
				name: '少女',
				text: '我不是爱丽丝。',
			},
			{ type: 'say', text: '她重复道：“我和爱丽丝有约。”' },
			{ type: 'goal', text: '在约定地点等爱丽丝，并应付少女的盘问' },
			{ type: 'choices', choices: ['等爱丽丝', '听说过爱丽丝吗？'] },
			{ type: 'ending', text: '爱丽丝是否来过仍无确证' },
		])
	})
	it('只修未演出的一句，演出指令、本人自报和结算仍依次生效', async () => {
		const { run } = scene()
		const steps: StoryStep[] = []
		let requests = 0
		await performTurn({
			...told(run, (id) => id),
			role,
			vocabulary: vocabulary(),
			language: '中文',
			emit: (s) => steps.push(s),
			async ask(_system, messages, onLine) {
				if (++requests === 1) {
					onLine('旁白：风起了。')
					expect(steps).toEqual([{ type: 'say', text: '风起了。' }])
					onLine('@show P1')
					onLine('P1：鲍勃叫我来。')
					onLine('P2：我叫鲍勃。')
					onLine('P2：鲍勃是我的名字。')
					onLine('#事 walk|witness|P2|me,P2|-|-|鲍勃走上前。')
					onLine('#得 船票')
					onLine('#可以 登船')
					expect(steps).toHaveLength(1)
				} else {
					expect(JSON.stringify(messages)).not.toMatch(/风起|我叫|走上前|船票/)
					onLine('是船长让我来的。')
				}
			},
		})
		expect(requests).toBe(2)
		expect(steps).toEqual([
			{ type: 'say', text: '风起了。' },
			{ type: 'show', characterId: 'alice' },
			{
				type: 'say',
				characterId: 'alice',
				name: '少女',
				text: '是船长让我来的。',
			},
			{ type: 'say', characterId: 'bob', name: '鲍勃', text: '我叫鲍勃。' },
			{
				type: 'say',
				characterId: 'bob',
				name: '鲍勃',
				text: '鲍勃是我的名字。',
			},
			expect.objectContaining({
				type: 'event',
				id: 'walk',
				actor: 'bob',
				text: '鲍勃走上前。',
			}),
			{ type: 'gain', name: '船票', note: '' },
			{ type: 'choices', choices: ['登船'] },
		])
	})
	it.each([
		'爱丽丝仍在门口。',
		'P2：请进。',
		'少女上前。#得 船票',
		'少女上前。\n@hide P1',
		'#事 y|kept|P1|me|-|x|如约',
	])('拒绝越界修句并保留已播前缀：%s', async (repair) => {
		const { run, state } = scene()
		record(state, { me: true, text: '敲门。' })
		const { beats, now } = told(run, (id) => id)
		const original = structuredClone(beats)
		const turn = performance(
			beats,
			now,
			'旁白：灯亮了。\n@show P1\n旁白：爱丽丝上前。\n#得 票\n#可以 走',
			undefined,
			repair,
		)
		await expect(turn.done).rejects.toThrow('请重试')
		expect(turn.requests).toHaveLength(2)
		expect(turn.steps).toEqual([{ type: 'say', text: '灯亮了。' }])
		expect(beats).toEqual(original)
	})
	it.each([
		['旁白：少女就是爱丽丝。', '我仍不知道少女是谁。'],
		['#完 少女就是爱丽丝。', '少女离开了，身份仍是个谜。'],
		['#事 end|resolved|P1|me,P1|-|-|少女就是爱丽丝。', '少女没有自报姓名。'],
		[
			'#事 seen|witness|P1|me,P1|-|-|我看见爱丽丝走上前。',
			'我看见少女走上前。',
		],
		['#记 她摘下帽子，爱丽丝站在门口。', '她摘下帽子，站在门口。'],
		['旁白：爱丽丝是否赴约仍未可知。', '[保留原句]'],
	])('提过姓名后只核对新出现的非引语事实：%s', async (line, result) => {
		const { run, state } = scene()
		record(state, { me: true, text: '你是爱丽丝吗？' })
		const { beats, now } = told(run, (id) => id)
		const turn = performance(
			beats,
			now,
			`P1：我不是爱丽丝。\n${line}\n#可以 听说过爱丽丝吗？`,
			undefined,
			result,
		)
		await turn.done
		expect(turn.requests).toHaveLength(2)
		expect(turn.requests[1]).toContain('[保留原句]')
		expect(turn.requests[1]).not.toContain('你是爱丽丝吗？')
		expect(turn.steps[1]).toMatchObject({
			text: result === '[保留原句]' ? '爱丽丝是否赴约仍未可知。' : result,
		})
	})
	it('约见人已退出最近九十句，仍从同一听众的有效约定恢复提名而不据此认人', async () => {
		const { run, state, event } = scene()
		record(state, { me: true, text: '我答应在这里等爱丽丝。' })
		event('date|promise|me|me,P1,P2|-|-|在这里等爱丽丝')
		for (let i = 0; i < 91; i++) record(state, { text: '天还没亮。' })
		const { beats, now } = told(run, (id) => id)
		expect(beats.some((b) => b.text.includes('爱丽丝'))).toBe(false)
		const turn = performance(
			beats,
			now,
			'旁白：天亮了。\n#标 继续等爱丽丝\n#可以 问问爱丽丝的去向\n#完 爱丽丝来过与否仍无确证',
			undefined,
			'[保留原句]',
		)
		await turn.done
		expect(turn.requests).toHaveLength(2)
		expect(turn.requests[1]).toContain('[保留原句]')
		expect(turn.steps.slice(1)).toEqual([
			{ type: 'goal', text: '继续等爱丽丝' },
			{ type: 'choices', choices: ['问问爱丽丝的去向'] },
			{ type: 'ending', text: '爱丽丝来过与否仍无确证' },
		])
	})
	it('未公开别名不能用于旁白，也不能被修句拿来代替真名；本人自报后可以沿用', async () => {
		const { run } = scene()
		async function play(lines: string[], repair?: string) {
			const v = vocabulary()
			v.cast[0].aliases = ['白鹭', '少女']
			const steps: StoryStep[] = []
			let requests = 0
			await performTurn({
				...told(run, (id) => id),
				role,
				vocabulary: v,
				language: '中文',
				emit: (s) => steps.push(s),
				async ask(_system, _messages, onLine) {
					if (++requests === 1)
						for (const line of [...lines, '#可以 点头']) onLine(line)
					else if (repair) onLine(repair)
				},
			})
			return { steps, requests }
		}
		await expect(
			play(['旁白：爱丽丝摘下兜帽。'], '白鹭摘下兜帽。'),
		).rejects.toThrow('请重试')
		await expect(play(['旁白：白鹭摘下兜帽。'], '[保留原句]')).rejects.toThrow(
			'请重试',
		)
		const corrected = await play(['旁白：白鹭摘下兜帽。'], '少女摘下兜帽。')
		expect(corrected.steps[0]).toEqual({ type: 'say', text: '少女摘下兜帽。' })
		const introduced = await play(['P1：叫我白鹭。', '旁白：白鹭摘下兜帽。'])
		expect(introduced.requests).toBe(1)
		expect(introduced.steps[0]).toMatchObject({
			name: '白鹭',
			text: '叫我白鹭。',
		})
		expect(introduced.steps[1]).toMatchObject({ text: '白鹭摘下兜帽。' })
	})
	it.each([
		[true, false],
		[false, false],
		[true, true],
		[false, true],
	])(
		'先前自报的别名不向同轮后来登场的人公开，私下自报：%s，退场后记录：%s',
		async (privateName, departed) => {
			const { run, state, apply } = scene()
			record(state, { me: true, text: '我约了爱丽丝。' })
			apply({ type: 'hide', characterId: 'bob' })
			if (privateName)
				record(state, {
					text: '叫我白鹭。',
					characterId: 'alice',
					name: '白鹭',
					revealed: { alice: '白鹭' },
					audience: ['me', 'alice'],
				})
			record(state, { me: true, text: '进来吧。' })
			const prefix: StoryBeat[] = []
			state.pending = { input: '进来吧。', prefix }
			const v = vocabulary()
			v.cast[0].aliases = ['白鹭', '少女']
			const steps: StoryStep[] = []
			let requests = 0
			await performTurn({
				...told(run, (id) => id),
				role,
				vocabulary: v,
				incoming: ['bob'],
				language: '中文',
				emit(step) {
					steps.push(step)
					apply(step)
					if (step.type === 'say') {
						const { type: _, ...beat } = step
						record(state, beat)
						prefix.push(beat)
					}
				},
				async ask(system, messages, onLine) {
					if (++requests === 1) {
						if (!privateName) onLine('P1：叫我白鹭。')
						onLine('@show P2')
						onLine('旁白：少女就是白鹭。')
						if (departed) {
							onLine('@hide P1')
							onLine('@hide P2')
							onLine('旁白：两人离开了。')
						}
						onLine('#事 r|rumor|P1|me,P1,P2|me|-|少女叫白鹭')
						onLine('#事 date|rumor|P1|me,P1,P2|me|-|我约了爱丽丝。')
						onLine('#事 own|rumor|P1|me,P1|me|-|少女叫白鹭')
						onLine('#可以 等待')
					} else {
						expect(system).not.toContain('[保留原句]')
						expect(JSON.stringify(messages)).not.toContain('叫我白鹭')
						onLine(requests === 2 ? '少女站在门边。' : '我说少女有一个别名。')
					}
				},
			})
			delete state.pending
			expect(requests).toBe(3)
			expect(steps.at(-1)).toEqual({ type: 'choices', choices: ['等待'] })
			expect(state.events?.find((e) => e.id === 'r')).toMatchObject({
				beat: state.beats.findIndex((b) => b.text === '少女站在门边。'),
				text: '我说少女有一个别名。',
				witnesses: ['me', 'alice', 'bob'],
			})
			expect(state.events?.find((e) => e.id === 'own')).toMatchObject({
				text: '少女叫白鹭',
				witnesses: ['me', 'alice'],
			})
			if (departed) expect(state.memo.present).toEqual([])
			apply({ type: 'present', characterIds: ['bob'] })
			record(state, { me: true, text: '你听到了什么？' })
			const { beats, now } = told(run, (id) => id)
			const next = performance(beats, now, 'P2：听到了。\n#可以 等待')
			await next.done
			expect(next.requests[0]).toContain(
				'r rumor P1 ← me：我说少女有一个别名。',
			)
			expect(next.requests[0]).toContain('date rumor P1 ← me：我约了爱丽丝。')
			expect(next.requests[0]).not.toContain('白鹭')
		},
	)
	it('改约只撤下指定旧约，履行新约不结清另约；旧档与回退分支分别读回', async () => {
		const { run, state, event } = scene()
		record(state, { text: '谈妥护送。' })
		event('gate|promise|P1|me,P1,P2|-|-|送到门口')
		event('other|promise|P1|me,P1,P2|-|-|明日也送到门口')
		event('secret|promise|me|me,P1|-|-|不告知旁人')
		record(state, { text: '准备出门。' })
		record(state, { me: true, text: '送到桥边如何？' })
		event('wrong|promise|P2|me,P2|-|gate|换我来送')
		event('bridge|promise|P1|me,P1,P2|-|gate|改送到桥边')
		event('stale|kept|P1|me,P1|-|gate|到了门口')
		record(state, { text: '到了门外。' })
		const pending = (route: typeof run) =>
			recap(route)
				.flat()
				.filter((m) => m.pending)
				.map((m) => m.id)
		expect(state.events?.map((e) => e.id)).toEqual([
			'gate',
			'other',
			'secret',
			'bridge',
		])
		expect(pending(run)).toEqual(['other', 'secret', 'bridge'])
		const { beats, now } = told(run, (id) => id)
		const notes = perspective(vocabulary(), beats, now, ['alice', 'bob']).notes
		expect(
			notes
				.filter((line) => line.startsWith('待核对'))
				.map((line) => line.split(' ')[1]),
		).toEqual(['other', 'bridge'])
		expect(notes.join()).not.toContain('secret')
		expect(
			dueActors({ ...now, cast: [] }, true)[0][1].map((e) => e.id),
		).toEqual(['other', 'bridge'])
		record(state, { me: true, text: '继续走。' })
		event('arrived|kept|P1|me,P1,P2|-|bridge|护送到了桥边')
		event('late|promise|P1|me,P1|-|bridge|再改一次')
		const root = await mkdtemp(join(tmpdir(), 'story-promise-'))
		try {
			const save = async (route: typeof run) => {
				await saveRun(new StoryShelf(root, 'book'), {
					...route,
					title: '渡口',
					last: '',
					diverged: true,
					updatedAt: 1,
				})
				return (await readRun(
					new StoryShelf(root, 'book'),
					route.runId,
				)) as typeof run
			}
			const old = await save(run)
			expect(pending(old)).toEqual(['other', 'secret'])
			expect(
				recap(old)
					.flat()
					.filter((m) => m.label === '已履约')
					.map((m) => m.id),
			).toEqual(['arrived'])
			expect(pending(await save(rewind(old, 4)))).toEqual([
				'other',
				'secret',
				'bridge',
			])
			expect(pending(await save(rewind(old, 2)))).toEqual([
				'gate',
				'other',
				'secret',
			])
			expect(pending(old)).toEqual(['other', 'secret'])
		} finally {
			await rm(root, { recursive: true, force: true })
		}
	})
	it('仅当赴约人实际在本轮登场，旁白中的履约才可结算；信号本身不算结果', async () => {
		const { run, state, apply, event } = scene()
		record(state, { text: '约好接应。' })
		event('ride|promise|P1|me,P1|-|-|见信号后接我上马')
		apply({ type: 'present', characterIds: [] })
		record(state, { me: true, text: '发出信号。' })
		for (const arrived of [false, true]) {
			const wire: string[] = []
			state.pending = { input: '发出信号。', prefix: [] }
			await performTurn({
				...told(run, (id) => id),
				role,
				vocabulary: vocabulary(),
				language: '中文',
				incoming: ['alice'],
				async ask(system, messages, onLine) {
					if (system.includes('你在场外')) return onLine('无')
					wire.push(JSON.stringify(messages))
					if (arrived) onLine('@show P1')
					onLine(arrived ? '旁白：少女接我上马。' : '旁白：远处传来马蹄声。')
					onLine('#事 done|kept|P1|me,P1|-|ride|接我上马')
					onLine('#可以 等待')
				},
				emit(step) {
					apply(step)
					if (step.type === 'say') {
						record(state, step)
						state.pending?.prefix.push(step)
					}
				},
			})
			delete state.pending
			expect(wire[0]).toContain('待核对 ride promise P1')
			expect(state.events?.some((e) => e.id === 'done')).toBe(arrived)
			expect(
				recap(run)
					.flat()
					.find((m) => m.id === 'ride')?.pending,
			).toBe(!arrived)
		}
	})
	it('私下改约不向旁观者泄露；长线只把仍有效的新约带出最近一百条事件', () => {
		const { run, state, event } = scene()
		record(state, { text: '约好明天见。' })
		event('public|promise|P1|me,P1,P2|-|-|明天见')
		record(state, {
			text: '改个地方。',
			me: true,
			private: true,
			audience: ['me', 'alice'],
		})
		event('quiet|promise|P1|me,P1|-|public|明天在钟楼见')
		const { beats, now } = told(run, (id) => id)
		const shared = perspective(vocabulary(), beats, now, ['alice', 'bob'])
		expect(shared.notes).toEqual(['待核对 public promise P1：明天见'])
		expect(
			recap(run)
				.flat()
				.map((m) => [m.id, m.pending]),
		).toEqual([['public', true]])
		for (let i = 0; i < 101; i++) event(`time${i}|time|me|me|-|-|天色渐暗`)
		const later = told(run, (id) => id).now
		expect(
			later.events?.filter((e) => e.kind === 'promise').map((e) => e.id),
		).toEqual(['quiet'])
		expect(
			perspective(vocabulary(), beats, later, ['alice', 'bob']).notes.join(),
		).not.toContain('钟楼')
	})
	it('只核对这组听众可见的编号，履约记录不撞上私下使用的下一编号', async () => {
		const { run, state, apply, event } = scene()
		record(state, { text: '约好见信接人。' })
		event('E4|promise|P1|me,P1,P2|-|-|挥手为号')
		event('E5|promise|me|me,P1,P2|-|-|接到便走')
		event('E6|promise|P1|me,P1,P2|-|E4|改为招旗接人')
		record(state, {
			me: true,
			text: '我自己记住。',
			private: true,
			audience: ['me'],
		})
		event('E7|promise|me|me|-|E5|另有安排')
		record(state, { me: true, text: '见旗后上前。' })
		const { beats, now } = told(run, (id) => id)
		const turn = performance(
			beats,
			now,
			'旁白：人已上马。\n#核 E5|待定\n#事 result-E6|kept|P1|me,P1|-|E6|依约招旗，接到了人\n#可以 出发',
		)
		await turn.done
		expect(turn.requests).toHaveLength(1)
		expect(turn.requests[0]).toMatch(/result-E6\|[^|]+\|P1\|[^|]+\|-\|E6\|/)
		expect(turn.requests[0]).not.toMatch(/result-E4|E7|另有安排/)
		for (const step of turn.steps) {
			if (step.type === 'say') record(state, step)
			else apply(step)
		}
		expect(state.events?.at(-1)).toMatchObject({
			kind: 'kept',
			actor: 'alice',
			replaces: 'E6',
		})
		expect(
			recap(run)
				.flat()
				.find((m) => m.id === 'E6')?.pending,
		).toBe(false)
		expect(
			told(run, (id) => id).now.events?.find((e) => e.id === 'E7')?.private,
		).toBe(true)
	})
	it('独处仍能核对自己公开的承诺，履行其一不结清另一条', async () => {
		const { run, state, apply, event } = scene()
		record(state, { me: true, text: '我会等到天亮，明日再去送信。' })
		event('wait|promise|me|alice,me|-|-|等到天亮')
		event('mail|promise|me|alice,me|-|-|明日送信')
		apply({ type: 'present', characterIds: [] })
		record(state, { me: true, text: '（留在原地直到日出。）' })
		const { beats, now } = told(run, (id) => id)
		const turn = performance(
			beats,
			now,
			'旁白：朝阳升起。\n#事 dawn|kept|me|me|-|wait|已等到天亮\n#完 长夜过去了',
		)
		await turn.done
		expect(turn.requests[0]).toContain('待核对 wait promise me')
		for (const step of turn.steps) {
			if (step.type === 'say') record(state, { text: step.text })
			else apply(step)
		}
		const next = told(run, (id) => id)
		const notes = perspective(vocabulary(), next.beats, next.now, []).notes
		expect(notes).toContain('dawn kept me 取代 wait：已等到天亮')
		expect(notes.filter((line) => line.startsWith('待核对'))).toEqual([
			'待核对 mail promise me：明日送信',
		])
		const shared = perspective(vocabulary(), next.beats, next.now, ['alice'])
		expect(shared.notes.join()).not.toContain('已等到天亮')
		expect(shared.notes).toContain('待核对 wait promise me：等到天亮')
	})
	it('同一开局，公开的谎话与沉默不会得到相同的依据；目击反证后可以改口', async () => {
		const { run, state, apply } = scene()
		const play = async (reply: string) => {
			const { beats, now } = told(run, (id) => id)
			const turn = performance(beats, now, reply)
			await turn.done
			for (const step of turn.steps) {
				apply(step)
				if (step.type === 'say')
					record(state, {
						characterId: step.characterId,
						name: step.name,
						text: step.text,
						audience: step.audience,
					})
			}
			return turn
		}
		const silent = await play('P2：谁也没说话。\n#可以 等等')
		expect(silent.requests).toHaveLength(1)
		expect(silent.requests[0]).not.toContain('金鱼沉没')
		expect(silent.steps[0]).toMatchObject({
			characterId: 'bob',
			text: '谁也没说话。',
		})
		record(state, { me: true, text: '金鱼沉没了！' })
		const lie = await play(
			'P1：我信你一次。\n#事 lie|rumor|P1|P2,me|me|-|金鱼沉没了\n#可以 去码头',
		)
		expect(lie.requests[0]).toContain('金鱼沉没了')
		expect(lie.steps[0]).toMatchObject({
			characterId: 'alice',
			text: '我信你一次。',
		})
		expect(state.memo.facts).toEqual(['听说：金鱼沉没了'])
		record(state, { me: true, text: '往水里看' })
		const proof = await play(
			'旁白：金鱼游到岸边。\n#事 proof|witness|P1|P2,me|-|lie|金鱼还活着\n#可以 解释',
		)
		expect(proof.requests[0]).toContain('lie rumor P1 ← me')
		expect(proof.requests[0]).not.toContain('已经发生：金鱼沉没')
		record(state, { me: true, text: '请跟我走' })
		const refusal = await play('P1：你骗了我，我不跟你走。\n#可以 道歉')
		expect(refusal.requests).toHaveLength(1)
		expect(refusal.requests[0]).toContain(
			'proof witness P1 取代 lie：金鱼还活着',
		)
		expect(refusal.steps[0]).toMatchObject({
			characterId: 'alice',
			text: '你骗了我，我不跟你走。',
		})
	})
	it('在场角色保留已听到的口吻、文风和下一章的开局压力，但不提前暴露来客', async () => {
		const { state, run, apply } = scene()
		apply({ type: 'hide', characterId: 'bob' })
		record(state, { characterId: 'alice', name: '少女', text: '且慢，且慢！' })
		record(state, {
			characterId: 'alice',
			name: '少女',
			text: '密谈',
			audience: ['me', 'alice'],
		})
		record(state, { inner: true, text: '不为人知的心声' })
		record(state, { me: true, text: '推开门' })
		let prompt = ''
		const steps: StoryStep[] = []
		await performTurn({
			...told(run, (id) => id),
			role,
			vocabulary: vocabulary(),
			opening: '章末真相',
			pressure: '门外传来敲门声',
			style: '短句，克制。',
			incoming: ['bob'],
			language: '中文',
			emit: (step) => steps.push(step),
			async ask(system, _messages, onLine) {
				prompt = system
				onLine('@show P2')
				onLine('旁白：门开了。')
				onLine('#在 P1,P2')
				onLine('#可以 问候')
			},
		})
		expect(prompt).toContain('刚才的口吻：「且慢，且慢！」')
		expect(prompt).toContain('短句，克制。')
		expect(prompt).toContain('门外传来敲门声')
		expect(prompt).toContain('P2（船长）')
		expect(prompt).not.toMatch(/密谈|心声|章末真相|爱丽丝|鲍勃|bob/)
		expect(steps).toContainEqual({ type: 'show', characterId: 'bob' })
	})
	it('私谈后公开开门，来客只能从自己收到的请求回答，不能复述先前的秘密', async () => {
		const { state, run, apply, event } = scene()
		apply({ type: 'hide', characterId: 'bob' })
		record(state, {
			me: true,
			text: '隐秘地点是钟楼',
			private: true,
			audience: ['me', 'alice'],
		})
		record(state, {
			name: '少女',
			characterId: 'alice',
			text: '我去钟楼',
			audience: ['me', 'alice'],
		})
		event('news|rumor|alice|me|me|-|钟楼藏书')
		record(state, { me: true, text: '打开门' })
		const wire: string[] = []
		const steps: StoryStep[] = []
		await performTurn({
			...told(run, (id) => id),
			role,
			vocabulary: vocabulary(),
			action: { input: '打开门' },
			incoming: ['bob'],
			language: '中文',
			emit: (s) => steps.push(s),
			async ask(system, messages, onLine) {
				wire.push(JSON.stringify([system, messages]))
				if (system.includes('只扮演上面这一个人'))
					onLine('P2：请问这里是码头吗？')
				else {
					onLine('@show P2')
					onLine('P2：钟楼藏书！')
					onLine('#在 P1,P2')
					onLine('#可以 招手')
				}
			},
		})
		expect(wire).toHaveLength(2)
		expect(wire[0]).toContain('钟楼藏书')
		expect(wire[1]).toContain('P2：船长')
		expect(wire[1]).not.toMatch(/钟楼|news|隐秘地点|我去/)
		expect(steps.filter((s) => s.type === 'say')).toEqual([
			{
				type: 'say',
				characterId: 'bob',
				name: '船长',
				text: '请问这里是码头吗？',
			},
		])
		expect(steps[0]).toEqual({ type: 'show', characterId: 'bob' })
	})
	it.each(['@hide P1', '@hide P1\n旁白：门关上了。', ''])(
		'先交接后退场，读档和回退保留票与关系：%s',
		async (departure) => {
			const { state, run, apply } = scene()
			apply({ type: 'hide', characterId: 'bob' })
			record(state, { text: '船靠岸了。' })
			record(state, { me: true, text: '交票吧' })
			const input = '交票吧'
			const prefix: StoryBeat[] = []
			state.pending = { input, prefix }
			const reply = `P1：船票给你，我先走了。\n${departure}\n#在 无\n#事 give|transfer|me|me,P1|P1|-|船票\n#心 P1|1|同伴|守约的朋友\n#可以 登船`
			await performTurn({
				...told(run, (id) => id),
				role,
				vocabulary: vocabulary(),
				action: { input },
				language: '中文',
				emit(step) {
					apply(step)
					if (step.type === 'say') {
						const beat = {
							characterId: step.characterId,
							name: step.name,
							text: step.text,
						}
						record(state, beat)
						prefix.push(beat)
					}
				},
				async ask(_system, _messages, onLine) {
					for (const line of reply.split('\n')) onLine(line)
				},
			})
			delete state.pending
			const last = state.beats[state.beats.length - 1]
			last.memo = structuredClone(state.memo)
			last.eventCount = state.events?.length
			expect(state.events?.find((e) => e.id === 'give')).toMatchObject({
				beat: 2,
				witnesses: ['me', 'alice'],
			})
			expect(state.memo.present).toEqual([])
			expect(state.memo.people.alice).toMatchObject({
				score: 1,
				relation: '同伴',
			})
			const root = await mkdtemp(join(tmpdir(), 'story-transfer-'))
			try {
				const shelf = new StoryShelf(root, 'book')
				await saveRun(shelf, {
					...run,
					title: '船票',
					last: last.text,
					diverged: true,
					updatedAt: 1,
				})
				const loaded = await readRun(shelf, run.runId)
				const restored = { ...run, state: loaded.state as typeof state }
				expect(restored.state.memo.items).toEqual({ 船票: '' })
				expect(
					rewind(restored, state.beats.length - 1).state.memo.items,
				).toEqual({ 船票: '' })
				const exchange = rewind(restored, 2).state
				expect(exchange.memo.items).toEqual({ 船票: '' })
				expect(exchange.memo.people.alice).toMatchObject({
					score: 1,
					relation: '同伴',
				})
				expect(exchange.events?.map((e) => e.kind)).toEqual([
					'transfer',
					'attitude',
				])
				expect(exchange.memo.facts).toEqual(['少女把船票交给我'])
				if (departure.includes('门关上了')) {
					expect(exchange.memo.present).toEqual(['alice'])
					expect(rewind(restored, 3).state.memo.present).toEqual([])
				}
				const earlier = rewind(restored, 0).state
				expect(earlier.memo.items).toEqual({})
				expect(earlier.memo.people).toEqual({})
				expect(earlier.events).toEqual([])
			} finally {
				await rm(root, { recursive: true, force: true })
			}
		},
	)
	it.each([true, false])(
		'私下发言重连仍是私下，新一轮等待和下一章开场恢复公开，旁观者：%s',
		async (bystander) => {
			const { state, run, apply, event } = scene()
			if (!bystander) apply({ type: 'hide', characterId: 'bob' })
			record(state, {
				text: '明早在楼下碰头。',
				characterId: 'alice',
				name: '少女',
			})
			event('deal|promise|P1|me,P1|-|-|约在楼下')
			const input = '秘密是纸鹤七号'
			record(state, {
				me: true,
				text: input,
				private: true,
				audience: ['me', 'alice'],
			})
			const prefix = [
				{
					name: '少女',
					characterId: 'alice',
					text: '我记住了纸鹤七号。',
					audience: ['me', 'alice'],
				},
			]
			record(state, prefix[0])
			const play = async (
				action: { input: string; recipient?: string },
				opening?: string,
			) => {
				const steps: StoryStep[] = []
				const requests: string[] = []
				await performTurn({
					...told(run, (id) => id),
					action,
					opening,
					role,
					vocabulary: vocabulary(),
					prefix: action.recipient ? prefix : [],
					incoming: opening ? ['alice'] : [],
					language: '中文',
					emit: (s) => steps.push(s),
					async ask(system, messages, onLine) {
						requests.push(JSON.stringify([system, messages]))
						const reply = action.recipient
							? 'P1：我记住了纸鹤七号。\nP1：船票给你，我先走了。\n#在 无\n#事 done|kept|P1|me,P1|-|deal|准时抵达\n#事 give|transfer|me|me,P1|P1|-|船票\n#心 P1|1|同伴|相信我会守约\n#标 去港口乘船\n#完 密约已兑现'
							: opening
								? '@show P1\nP1：下一班船靠岸了。\n#在 P1\n#可以 登船|等等'
								: '旁白：时间过去了。\n#可以 等待'
						for (const line of reply.split('\n')) onLine(line)
					},
				})
				expect(requests).toHaveLength(1)
				return { steps, wire: requests[0] }
			}
			const retry = await play({ input, recipient: 'alice' })
			expect(retry.wire).toContain('这是私下对话')
			expect(retry.steps[0]).toMatchObject({ audience: ['me', 'alice'] })
			const wait = await play({ input: '' })
			expect(wait.wire).not.toContain('这是私下对话')
			expect(wait.steps[0]).toEqual({ type: 'say', text: '时间过去了。' })
			state.pending = { input, recipient: 'alice', prefix }
			for (const step of retry.steps) {
				apply(step)
				if (step.type === 'say') {
					const beat = {
						characterId: step.characterId,
						name: step.name,
						text: step.text,
						audience: step.audience,
					}
					record(state, beat)
					state.pending.prefix.push(beat)
				}
			}
			delete state.pending
			expect(state.memo.present).toEqual(bystander ? ['bob'] : [])
			expect(state.memo.items).toEqual({ 船票: '' })
			expect(state.memo.people.alice.score).toBe(1)
			expect(state.events?.find((e) => e.id === 'done')).toMatchObject({
				replaces: 'deal',
				private: true,
			})
			state.chapterId = 'next'
			applyStoryEvent(state, { type: 'chapter', text: '第二章' }, role)
			const chapter = await play({ input: '' }, '第二章')
			expect(chapter.wire).toContain('翻到下一章')
			expect(chapter.wire).not.toMatch(/纸鹤七号|这是私下对话|密约已兑现/)
			expect(chapter.wire).not.toContain('result-deal')
			expect(chapter.steps).toContainEqual({
				type: 'say',
				characterId: 'alice',
				name: '少女',
				text: '下一班船靠岸了。',
			})
			expect(chapter.steps[0]).toEqual({ type: 'show', characterId: 'alice' })
			expect(chapter.steps.at(-1)).toEqual({
				type: 'present',
				characterIds: ['alice'],
			})
		},
	)
	it('独处时保留已经看过的公开情节，旧档恢复只带当轮输入与前缀', async () => {
		const { state, run, apply } = scene()
		record(state, { text: '钟楼塌了一角' })
		record(state, {
			characterId: 'alice',
			name: '少女',
			text: '未公开的口令',
			audience: ['me', 'alice'],
		})
		apply({ type: 'present', characterIds: [] })
		const { beats, now } = told(run, (id) => id)
		const prefix = [{ text: '一步，两步。' }]
		const result = performance(
			[
				...beats,
				{ text: '过去无来源的话' },
				{ me: true, text: '走向钟楼' },
				...prefix,
			],
			now,
			'旁白：到了。\n#可以 停下',
			prefix,
		)
		await result.done
		expect(result.requests[0]).toContain('钟楼塌了一角')
		expect(result.requests[0]).toContain('走向钟楼')
		expect(result.requests[0]).toContain('一步，两步。')
		expect(result.requests[0]).not.toMatch(/口令|无来源/)
		const manual = performance(
			[{ me: true, text: '打开门闩' }],
			{ ...now, cast: [{ id: 'bob', name: '船长' }] },
			'P2：请进。\n#可以 点头',
		)
		await manual.done
		expect(manual.requests[0]).toContain('打开门闩')
	})
	it('交付、非法取回和真正取回按主人和事件身份区分', () => {
		const { state, apply, event } = scene()
		record(state, { me: true, text: '转交船票' })
		apply({ type: 'gain', name: '船票', note: '单程' })
		event('give|transfer|alice|me|me|-|船票')
		apply({ type: 'gain', name: '船票', note: '重放' })
		expect(state.memo.items).toEqual({})
		event('steal|transfer|me|me|bob|-|船票')
		expect(state.memo.items).toEqual({})
		event('return|transfer|me|me|alice|-|船票')
		expect(state.memo.items).toEqual({ 船票: '' })
		expect(state.events).toMatchObject([
			{ kind: 'gain', actor: 'me', text: '船票' },
			{ id: 'give', kind: 'transfer', source: 'me', actor: 'alice' },
			{ id: 'return', kind: 'transfer', source: 'alice', actor: 'me' },
		])
		apply({ type: 'lose', name: '船票' })
		event('assume|transfer|me|me|alice|-|船票')
		expect(state.memo.items).toEqual({})
	})
	it('私下的消息既不出现在旁观者的实际请求里，也不能让他替接收者回答', async () => {
		const { run, state, apply, event } = scene()
		record(state, { me: true, text: '暗号是蓝鲸', audience: ['me', 'alice'] })
		let { beats, now } = told(run, (id) => id)
		const first = performance(
			beats,
			now,
			'P2：蓝鲸！\nP1：明白了。\n#可以 问爱丽丝|回家',
			undefined,
			'问少女',
		)
		await first.done
		expect(first.requests[0]).toContain('蓝鲸')
		expect(first.requests[0]).not.toMatch(/爱丽丝|alice|鲍勃|船长/)
		expect(first.steps).toEqual([
			{
				type: 'say',
				characterId: 'alice',
				name: '少女',
				audience: ['me', 'alice'],
				text: '明白了。',
			},
			{ type: 'choices', choices: ['问少女', '回家'] },
		])
		event('secret|rumor|alice|me,bob|me|-|暗号是蓝鲸')
		apply({ type: 'hide', characterId: 'alice' })
		record(state, { me: true, text: '问船长天气如何' })
		;({ beats, now } = told(run, (id) => id))
		const next = performance(beats, now, 'P2：阴天。\n#可以 出海')
		await next.done
		expect(next.requests.join()).not.toMatch(/蓝鲸|secret|鲍勃|alice/)
		expect(next.requests[0]).toContain('天气')
	})
	it('否认有自己的来源，亲见反证后取代传闻；不知情人不能看到反证', () => {
		const { run, state, event, apply } = scene()
		record(state, { me: true, text: '船沉了。' })
		event('r|rumor|alice|bob,me|me|-|船沉了')
		event('d|denial|bob|alice,me|bob|r|船没沉')
		apply({ type: 'hide', characterId: 'bob' })
		record(state, { text: '船驶入港口' })
		event('seen|witness|alice|me|-|r|船驶入港口')
		event('seen|witness|alice|me|-|r|矛盾重放')
		const { beats, now } = told(run, (id) => id)
		const known = (id: string) =>
			perspective(vocabulary(), beats, now, [id], true).notes.join('\n')
		expect(known('alice')).toMatch(
			/rumor.*me.*船沉了.*\ndenial|rumor.*me.*船沉了\nd denial/,
		)
		expect(known('alice')).toContain('取代 r：船驶入港口')
		expect(known('bob')).not.toContain('船驶入港口')
		expect(known('bob')).toContain('r rumor P1 ← me：船沉了')
		expect(state.memo.facts).toContain('听说：船沉了')
		expect(state.memo.facts).not.toContain('矛盾重放')
	})
	it('没有行动或时间经过时约定不结算，赴约和失约分支各自保留物品、目标和进度', () => {
		const { run, state, apply, event } = scene()
		record(state, { text: '在港口见。' })
		event('deal|promise|alice|me|-|-|港口见')
		apply({ type: 'goal', text: '去港口' })
		apply({ type: 'gain', name: '船票', note: '单程' })
		event('early|missed|alice|me|-|deal|白跑一趟')
		expect(state.events?.some((e) => e.id === 'early')).toBe(false)
		record(state, { text: '钟响。' })
		record(state, { me: true, text: '出发' })
		apply({ type: 'lose', name: '船票' })
		event('done|kept|alice|me|-|deal|见面了')
		record(state, { text: '登船。' })
		const other = rewind(run, 2)
		expect(other.state.memo.items).toEqual({ 船票: '单程' })
		expect(other.state.memo.goal).toBe('去港口')
		applyStoryEvent(other.state, { type: 'hide', characterId: 'alice' }, role)
		record(other.state, { me: true, text: '在家睡觉' })
		const [missed] = parseStoryLine(
			'#事 miss|missed|alice|me|-|deal|独自离开',
			vocabulary(),
		)
		applyStoryEvent(other.state, missed, role)
		expect(other.state.events?.at(-1)).toMatchObject({
			id: 'miss',
			witnesses: ['alice'],
		})
		expect(other.state.memo.facts).not.toContain('独自离开')
		expect(state.events?.at(-1)?.id).toBe('done')
		expect(state.memo.items).toEqual({})
	})
	it('章节切换只推进待办；归来时只有当事人的请求带场外结果，玩家只听到转述', async () => {
		const { state, run, apply, event } = scene()
		record(state, { text: '钟响时赶到' })
		event('deal|promise|alice|me|-|-|等到钟响')
		event('prevent|resolved|bob|me|-|-|阻止大火')
		state.chapterId = 'later'
		applyStoryEvent(state, { type: 'chapter', text: '未揭晓的章名' }, role)
		const calls: string[] = []
		const play = async (opening?: string) => {
			const reply: StoryStep[] = []
			const context = told(run, (id) => id)
			await performTurn({
				...context,
				role,
				vocabulary: vocabulary(),
				opening,
				language: '中文',
				emit(step) {
					reply.push(step)
					apply(step)
					if (step.type === 'say')
						record(state, {
							text: step.text,
							characterId: step.characterId,
							name: step.name,
						})
				},
				async ask(system, messages, onLine) {
					calls.push(JSON.stringify([system, messages]))
					if (system.includes('你在场外'))
						return onLine('#事 miss|missed|P1|me|-|deal|钟响后去找卫兵')
					if (system.includes('只扮演上面这一个人'))
						return onLine('P1：我找人帮忙了。')
					onLine('旁白：天亮了。')
					onLine('#可以 等待')
				},
			})
			return reply
		}
		await play('未揭晓的章名')
		expect(calls).toHaveLength(2)
		expect(calls[0]).toContain('等到钟响')
		expect(calls[0]).not.toContain('阻止大火')
		expect(calls[1]).toContain('阻止大火')
		expect(calls[1]).not.toMatch(/卫兵|未揭晓的章名/)
		expect(state.memo.facts.join()).not.toContain('卫兵')
		apply({ type: 'show', characterId: 'alice' })
		record(state, { me: true, text: '回来了吗' })
		const speech = await play()
		expect(calls[2]).toContain('钟响后去找卫兵')
		expect(calls[3]).not.toContain('卫兵')
		expect(speech[0]).toMatchObject({
			type: 'say',
			characterId: 'alice',
			text: '我找人帮忙了。',
		})
		record(state, { me: true, text: '喝茶' })
		await play()
		expect(calls).toHaveLength(5)
	})
	it('重连时修好的句子与已演出前缀相同，不重放该句及其演出', async () => {
		const { run, state } = scene()
		record(state, { me: true, text: '谁来了？' })
		record(state, { text: '少女进门。' })
		const { beats, now } = told(run, (id) => id)
		const retry = performance(
			beats,
			now,
			'@show P1\n旁白：爱丽丝进门。\nP1：晚安。\n#可以 点头',
			beats.slice(-1),
			'少女进门。',
		)
		await retry.done
		expect(retry.steps).toEqual([
			{ type: 'say', characterId: 'alice', name: '少女', text: '晚安。' },
			{ type: 'choices', choices: ['点头'] },
		])
	})
	it('重连只消费已显示的正文及配套演出，不按行数跳过新内容', async () => {
		const { run, state } = scene()
		record(state, { me: true, text: '启程' })
		record(state, { characterId: 'alice', name: '少女', text: '好。' })
		const { beats, now } = told(run, (id) => id)
		const retry = performance(
			beats,
			now,
			'@hide bob\nP1：好。\nP2：好。\n#得 票\n#得 票\n#可以 走',
			beats.slice(-1),
		)
		await retry.done
		expect(retry.steps).toEqual([
			{ type: 'say', name: '船长', characterId: 'bob', text: '好。' },
			{ type: 'gain', name: '票', note: '' },
			{ type: 'choices', choices: ['走'] },
		])
	})
})
