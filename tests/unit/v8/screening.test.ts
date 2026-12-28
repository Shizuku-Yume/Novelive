import { formatVersion } from '@novelive/format/model'
import { expect, it } from 'vitest'
import type { CommandInput } from '../../../packages/creator/src/contract'
import { repeatedPassages } from '../../../packages/creator/src/crew/tools/art/repeated-passages'
import { screenDraft } from '../../../packages/creator/src/crew/tools/art/screening'
import { saveCharacterOverride } from '../../../packages/creator/src/domain/bible'
import {
	encode,
	readScene,
} from '../../../packages/ui/src/features/script/document'
import { swapEntrance } from '../../../packages/ui/src/features/script/screening-gaze'
import { replayScenario } from '../../fixtures/crew-decisions'
import { textSse } from '../../fixtures/kernel-sse'
import {
	chapterId,
	picture,
	upload,
	volumeId,
	workId,
} from '../../fixtures/v8-k6'

it('checks locally without a vision model, never reporting an unseen frame as reviewed', async () => {
	await replayScenario(async (h) => {
		const checked = await h.call('screening.check', {
			...draft(first),
			workId,
			chapterId,
		})
		expect(checked.model).toBeNull()
		expect(checked.checked).toBe(1)
		expect(h.requests).toEqual([])
	})
})

it('rejects model changes before sending selected images and rejects invented frame numbers', async () => {
	const png = `data:image/png;base64,${(await picture('blue')).toString('base64')}`
	await replayScenario(
		async (h) => {
			const { model } = await h.call('screening.check', {
				...draft(first),
				workId,
				chapterId,
			})
			if (!model) throw new Error('missing model')
			const ask = (binding: string, dialogue: string) =>
				h.call('screening.review', {
					workId,
					chapterId,
					binding,
					language: 'zh-CN',
					frames: [{ phase: '本句完成', dialogue, png }],
				})
			await expect(ask('different', '请勿发送')).rejects.toMatchObject({
				code: 'stale_revision',
			})
			expect(h.requests).toEqual([])
			await expect(ask(model.binding, '只看本句')).rejects.toMatchObject({
				code: 'invalid_state',
			})
			await expect(ask(model.binding, '转身')).resolves.toEqual({ issues: [] })
			expect(h.requests).toHaveLength(2)
			expect(h.requests[0]).toContain('只看本句')
			expect(h.requests[0]).toContain(png)
			expect(h.requests[0]).not.toContain('等天亮')
		},
		() => ({
			imageEngine: {
				async renderImage() {
					throw new Error('review must not paint')
				},
			},
			offlineTurn: (n) =>
				textSse({
					issues:
						n === 1
							? [
									{
										frame: 2,
										seen: '错误帧',
										reason: '越界',
										suggestion: '不采用',
									},
								]
							: [],
				}),
		}),
	)
})
it('requires both settled frames before sending a comparison and anchors judgments to the cut', async () => {
	const png = `data:image/png;base64,${(await picture('blue')).toString('base64')}`
	await replayScenario(
		async (h) => {
			const { model } = await h.call('screening.check', {
				...draft(first),
				workId,
				chapterId,
			})
			if (!model) throw new Error('missing model')
			const frames = ['切换前', '切换中', '本句完成'].map((phase) => ({
				phase,
				dialogue: '',
				png,
			}))
			const ask = (count: number) =>
				h.call('screening.review', {
					workId,
					chapterId,
					binding: model.binding,
					language: 'zh-CN',
					compareToFirst: 3,
					frames: frames.slice(0, count),
				})
			await expect(ask(2)).rejects.toMatchObject({ code: 'invalid_state' })
			expect(h.requests).toEqual([])
			await expect(ask(3)).rejects.toMatchObject({ code: 'invalid_state' })
			await expect(ask(3)).resolves.toMatchObject({ issues: [{ frame: 3 }] })
		},
		() => ({
			imageEngine: {
				async renderImage() {
					throw new Error('review must not paint')
				},
			},
			offlineTurn: (n) =>
				textSse({
					issues: [
						{
							frame: n === 1 ? 2 : 3,
							seen: '手中物件不见了',
							reason: '没有放下',
							suggestion: '保留物件',
						},
					],
				}),
		}),
	)
})

function draft(...bodies: string[]): CommandInput<'screening.check'> {
	const ids = bodies.map((_, i) => `p000${i + 1}`)
	return {
		workId: 'work',
		chapterId: 'ch0001',
		speakerNames: { ada: '阿妲' },
		customMarks: [],
		paragraphIds: ids,
		registry: {
			formatVersion,
			entries: [
				'hall/day',
				'hall/night',
				'port/day',
				'ada/coat/neutral',
				'ada/dress/neutral',
				'ada/coat/cry',
				'cg-waves',
			].map((id) => ({
				id,
				path: `${id}.webp`,
				status: id.endsWith('/cry') ? 'placeholder' : 'drawn',
				aliases: [],
				type: id.startsWith('cg-')
					? 'cg'
					: id.startsWith('ada/')
						? id.endsWith('/cry')
							? 'expression'
							: 'character'
						: 'location',
			})),
		},
		scenes: bodies.map((body, i) => ({
			sceneId: `0000000${i + 1}`,
			nvs: `scene 场次\nsource ${ids[i]}-${ids[i]}\n\n${body}\n`,
		})),
	}
}
const first = `@bg hall/day none
@show ada/coat/neutral center
ada: 等天亮。 #0011`

it('compares only verified two-way dialogue and changes just the two concrete entrances', async () => {
	await replayScenario(async (h, project) => {
		const ada = 'ada/coat/neutral',
			bob = 'bob/coat/neutral',
			smile = 'ada/coat/smile'
		const entries: CommandInput<'screening.check'>['registry']['entries'] = []
		for (const [id, color, direction] of [
			[ada, 'red', 'left'],
			[bob, 'blue', 'right'],
			[smile, 'green', null],
		] as const) {
			const person = id.split('/')[0]
			if (direction)
				await saveCharacterOverride(
					project,
					{ workId, volumeId },
					{
						id: person,
						name: person,
						aliases: [],
						status: 'confirmed',
						firstSeenChapter: chapterId,
					},
				)
			const type = direction ? 'character' : 'expression'
			const {
				currentContent: { contentId },
			} = await upload(h, id, color, 0, type)
			entries.push({
				id,
				path: `editor/${contentId}.webp`,
				status: 'drawn',
				type,
				aliases: [],
			})
			if (direction)
				await h.call('bibleAssets.setCostumeFacing', {
					workId,
					volumeId,
					facing: { assetId: id, contentId, direction },
				})
		}
		entries.push({
			id: 'cg-dock',
			type: 'cg',
			path: 'editor/dock.webp',
			status: 'drawn',
			aliases: [],
		})
		const opening = `  @show ${bob}  right none 0\n@show ${ada} left`
		const dialogue = `ada: 在吗？ #0001\n@face ada/smile\nbob: 在。 #0002`
		const script = `${opening}\n${dialogue}`
		function input(...body: string[]) {
			const data = draft(...body)
			data.workId = workId
			data.chapterId = chapterId
			data.speakerNames.bob = '鲍勃'
			data.speakerNames.eve = '伊芙'
			data.registry.entries = entries
			return data
		}
		const check = async (...body: string[]) =>
			(await h.call('screening.check', input(...body))).findings.find(
				(f) => f.kind === 'gaze',
			)
		const clue = await check(script)
		expect(clue).toMatchObject({
			from: '0001',
			through: '0002',
			gaze: { left: 'ada', right: 'bob', swap: { left: ada, right: bob } },
		})
		if (!clue) throw new Error('Missing gaze exchange')
		const source = input(script).scenes[0]
		const scenes = [readScene({ ...source, sourceIds: ['p0001'] })]
		const swapped = swapEntrance(scenes, clue)
		if (!swapped) throw new Error('Missing swap')
		expect(encode(scenes[0]).nvs).toBe(source.nvs)
		expect(encode(swapped[0]).nvs).toBe(
			source.nvs
				.replace(`${bob}  right`, `${bob}  left`)
				.replace(`${ada} left`, `${ada} right`),
		)
		expect((await check(script))?.key).toBe(clue.key)
		expect(
			await check(`${opening}\nada: 谁？ #0001\nada: 出来！ #0002`),
		).toBeUndefined()
		expect(await check(script.replace('bob:', 'bob (inner):'))).toBeUndefined()
		expect(
			await check(
				script.replace(
					`@show ${ada} left`,
					`@show ${ada} center\n@move center right`,
				),
			),
		).toBeUndefined()
		expect(await check(`@cg cg-dock\n${script}`)).toBeUndefined()
		for (const cue of ['@zoom 2 left', '@shadow ada on']) {
			expect(await check(`${opening}\n${cue}\n${dialogue}`)).toBeUndefined()
			expect(
				await check(script.replace('@face', `${cue}\n@face`)),
			).toBeUndefined()
		}
		expect(await check(script.replace('bob:', 'eve:'))).toBeUndefined()
		expect(
			await check(
				script
					.replace(`${bob}  right`, `${bob}  left`)
					.replace(`${ada} left`, `${ada} right`),
			),
		).toBeUndefined()
		const scoped = input(': 开门。 #0003', script)
		scoped.sceneId = scoped.scenes[0].sceneId
		expect(
			(await h.call('screening.check', scoped)).findings.some(
				(f) => f.kind === 'gaze',
			),
		).toBe(false)
		scoped.sceneId = scoped.scenes[1].sceneId
		expect(
			(await h.call('screening.check', scoped)).findings.find(
				(f) => f.kind === 'gaze',
			)?.gaze?.swap,
		).toEqual({ left: ada, right: bob })
		const implicit = await check(
			script.replace(
				`@show ${bob}  right none 0\n@show ${ada} left`,
				`@show ${ada} left\n@face ${bob}`,
			),
		)
		expect(implicit?.gaze?.left).toBe('ada')
		expect(implicit?.gaze?.swap).toBeUndefined()
		const exits = `${script}\n@hide ada\n@hide bob`
		const reenter = `@show ${ada} left\n@face ada/smile\n: 她笑了。 #0004`
		expect(
			(await check(`${exits}\n: 安静。 #0003\n${reenter}`))?.gaze?.swap,
		).toEqual({ left: ada, right: bob })
		for (const body of [
			script.replace('right none', 'right fade'),
			script.replace('@face', '@wait 1 #0004\n@face'),
			script.replace('@face', '@zoom 1.1 left\n@face'),
			`${script}\n@hide left\n: 安静。 #0003`,
			`${exits}\n${reenter}`,
			`${exits} fade 1\n: 安静。 #0003`,
			`${script}\n@hide ada\n@hide bob\n: 安静。 #0003\n@face ada/smile\nada: 等等。 #0004`,
		]) {
			const complex = await check(body)
			expect(complex?.gaze).toMatchObject({ left: 'ada', right: 'bob' })
			expect(complex?.gaze?.swap).toBeUndefined()
		}
		const inherited = await check(`${opening}\n: 门开了。 #0003`, dialogue)
		expect(inherited?.gaze?.left).toBe('ada')
		expect(inherited?.gaze?.swap).toBeUndefined()
		const changed = project.store.getAsset(workId, ada)
		if (!changed?.currentContent) throw new Error('Missing portrait')
		await h.call('bibleAssets.setCostumeFacing', {
			workId,
			volumeId,
			facing: {
				assetId: ada,
				contentId: changed.currentContent.contentId,
				direction: 'front',
			},
		})
		expect(await check(script)).toBeUndefined()
		await h.call('bibleAssets.setCostumeFacing', {
			workId,
			volumeId,
			facing: {
				assetId: ada,
				contentId: changed.currentContent.contentId,
				direction: 'left',
			},
		})
		const redrawn = await upload(
			h,
			ada,
			'purple',
			changed.revision,
			'character',
		)
		const plain = `${opening}\nada: 是你？ #0001\nbob: 是我。 #0002`
		expect(await check(plain)).toBeUndefined()
		await h.call('bibleAssets.setCostumeFacing', {
			workId,
			volumeId,
			facing: {
				assetId: ada,
				contentId: redrawn.currentContent.contentId,
				direction: 'left',
			},
		})
		expect(await check(plain)).toBeUndefined()
		entries[0].path = `editor/${redrawn.currentContent.contentId}.webp`
		expect((await check(plain))?.gaze?.left).toBe('ada')
		expect(await check(script)).toBeUndefined()
		expect(h.requests).toEqual([])
	})
})

function handoff(beats: number) {
	const input = draft(
		first,
		`ada: 有人敲门。 #0001
bob: 收到了。 #0002
: 门响了一声。 #0003
${script(
	Array.from({ length: beats }, (_, i) => `第${i}份。`),
	'bob',
)}
@hide center
: 一地纸箱。 #0004`,
	)
	input.speakerNames.bob = '鲍勃'
	input.sceneId = input.scenes[1].sceneId
	return input
}

it.each([6, 22])(
	'anchors the two-beat handoff, not all %i silent beats in the inherited slot',
	(beats) => {
		const input = handoff(beats)
		const clue = () =>
			screenDraft(input).findings.find((f) => f.kind === 'lingering')
		const original = clue()
		expect(original).toMatchObject({
			from: '0003',
			through: '1000',
			subject: 'ada',
			tail: { beats, slot: 'center' },
			context: [{ lineId: '0002' }, { lineId: '0003' }, { lineId: '1000' }],
		})
		input.range = {
			sceneId: input.scenes[1].sceneId,
			from: '0003',
			through: '0003',
		}
		expect(clue()?.key).toBe(original?.key)
		input.scenes[1].nvs = input.scenes[1].nvs.replace('第4份', '换一份')
		expect(clue()?.key).not.toBe(original?.key)
	},
)

it('describes the visible side after a move but tracks the original slot until hide', () => {
	const input = handoff(6)
	input.scenes[0].nvs = input.scenes[0].nvs.replace(
		'neutral center',
		'neutral center\n@move center right',
	)
	expect(
		screenDraft(input).findings.find((f) => f.kind === 'lingering')?.tail,
	).toEqual({ beats: 6, slot: 'right' })
})
it('does not turn a departure phrase, a return, deliberate direction or CG coverage into a silent tail', () => {
	for (const cue of [
		'@hide ada',
		'@cg cg-waves',
		'@hide ada\n@show ada/coat/neutral center',
		'@fg cg-waves',
		'@move center right\n@zoom 2 left',
		'@shadow ada on',
		'ada: 回来了。 #0022',
	]) {
		const input = handoff(6)
		input.scenes[1].nvs = input.scenes[1].nvs.replace(
			'门响了一声。 #0003',
			`她离开又走回来。 #0003\n${cue}`,
		)
		expect(
			screenDraft(input).findings.some((f) => f.kind === 'lingering'),
		).toBe(false)
	}
})

it('moves only an available face across an uninterrupted narrative handoff', () => {
	const input = draft(`${first}
: 她轻轻点头。 #0012
@face ada/coat/cry
ada: 没事。 #0013`)
	const reaction = () =>
		screenDraft(input).findings.find((f) => f.kind === 'reaction')
	expect(reaction()).toBeUndefined()
	input.registry.entries[5].status = 'drawn'
	expect(reaction()).toMatchObject({
		subject: 'ada/coat/cry',
		from: '0012',
		through: '0013',
	})
	const nvs = input.scenes[0].nvs
	input.scenes[0].nvs = nvs.replace(': 她轻轻', '@shadow ada on\n: 她轻轻')
	expect(reaction()).toBeUndefined()
	for (const cue of [
		'@wait 1 #0014',
		'@cg cg-waves',
		'@hide ada',
		'@show ada/dress/neutral center',
	]) {
		input.scenes[0].nvs = nvs.replace('@face', `${cue}\n@face`)
		expect(reaction()).toBeUndefined()
	}
})

it.each([
	'@fg cg-waves',
	'@zoom 2 right',
	'@show bob/coat/neutral right\n@move right left',
])('does not move or compare faces hidden by %s', (cue) => {
	const input = draft(`@show ada/coat/neutral left
${cue}
: 等了等。 #0011
@face ada/coat/cry
ada: 没事。 #0012
: 她擦眼。 #0013
@face ada/coat/neutral
ada: 走吧。 #0014`)
	const entries = input.registry.entries
	entries[5].status = 'drawn'
	entries.push({ ...entries[3], id: 'bob/coat/neutral', path: 'bob.webp' })
	const clues = () =>
		screenDraft(input).findings.filter(
			(f) => f.kind === 'reaction' || f.comparison,
		)
	expect(clues()).toEqual([])
	input.scenes[0].nvs = input.scenes[0].nvs.replace(cue, '')
	expect(clues().map((f) => f.kind)).toEqual(['reaction', 'continuity'])
})

it('counts a real portrait fallback for presence but not as the requested expression', () => {
	const input = draft(`${first}
: 她点头。 #0012
@face ada/coat/cry
ada: 好。 #0013
@cg cg-waves
: 浪花。 #0014`)
	const entries = input.registry.entries
	entries[5].path = entries[3].path
	entries[6].depicts = { characters: ['ada'] }
	const findings = screenDraft(input).findings
	expect(findings.some((f) => f.kind === 'reaction' || f.comparison)).toBe(
		false,
	)
	expect(findings.some((f) => f.kind === 'placeholder')).toBe(true)
	input.scenes[0].nvs = input.scenes[0].nvs.replace(
		'@face',
		'@show bob/coat/neutral right\n@face',
	)
	entries.push({ ...entries[3], id: 'bob/coat/neutral', path: 'bob.webp' })
	const mistaken = () =>
		screenDraft(input).findings.some((f) => f.kind === 'misattributed')
	expect(mistaken()).toBe(false)
	entries[5].path = 'bob.webp'
	expect(mistaken()).toBe(true)
})

it('compares the foreground cast and ignores a CG change behind it until uncovered', () => {
	const input = draft(`${first}
@fg cg-waves
: 浪花。 #0012
@cg cg-shore
: 仍在海上。 #0013
@fg none
: 岸边。 #0014`)
	const cg = input.registry.entries[6]
	cg.depicts = { characters: ['ada/coat'] }
	input.registry.entries.push({ ...cg, id: 'cg-shore', path: 'shore.webp' })
	const cuts = () =>
		screenDraft(input)
			.findings.filter((f) => f.comparison)
			.map((f) => f.from)
	expect(cuts()).toEqual(['0012', '0014'])
	cg.path = 'editor/unavailable/waves.webp'
	expect(cuts()).toEqual(['0013'])
})

it('distinguishes a held face from two changes before the same sentence', () => {
	const issues = (seconds: number) =>
		screenDraft(
			draft(`${first}
@face ada/cry
@wait ${seconds} #0012
@face ada/neutral
: 门开了。 #0013`),
		).findings.filter((f) => f.kind === 'expression')
	expect(issues(0)).toMatchObject([{ from: '0013' }])
	expect(issues(1)).toEqual([])
})

it('offers a visual sample on the setting and the action before a CG, not a verdict about unseen art', () => {
	const input = draft(`@bg hall/night none
@show ada/coat/neutral center
: 晨会。 #0011
@face ada/cry
: 她举起奖杯。 #0012
@cg cg-waves
: 台下欢呼。 #0013`)
	expect(screenDraft(input).findings.filter((f) => f.probe)).toMatchObject([
		{ kind: 'sample', probe: 'setting', from: '0011', subject: 'hall/night' },
		{ kind: 'sample', probe: 'action', from: '0012' },
	])

	// Finished art makes the adjacent cut comparable, not the action redundant.
	for (const entry of input.registry.entries) {
		entry.status = 'drawn'
		if (entry.type === 'cg') entry.depicts = { characters: ['ada'] }
	}
	const { findings } = screenDraft(input)
	expect(findings.find((f) => f.probe === 'action')).toMatchObject({
		from: '0012',
	})
	expect(findings.find((f) => f.comparison)).toMatchObject({
		from: '0013',
		comparison: { source: 'cg', actors: ['ada'] },
	})
})

it('samples a narrated entrance look reverting as the actor speaks, not every expression or static line', () => {
	const input = draft(`${first}
@face ada/cry
: 天亮了。 #0012
: 远处有声音。 #0013
@face ada/coat/neutral
ada: 谁？ #0014
@face ada/cry
ada: 是谁？ #0015
@face ada/coat/neutral
ada: 好了。 #0016`)
	const cuts = () => screenDraft(input).findings.filter((f) => f.comparison)
	expect(cuts()).toEqual([]) // the expression is still a placeholder
	const face = input.registry.entries.find((entry) => entry.id.endsWith('/cry'))
	if (!face) throw new Error('missing face')
	face.status = 'drawn'
	expect(cuts()).toMatchObject([
		{
			from: '0014',
			comparison: { source: 'pose', actors: ['ada'] },
			context: [{ lineId: '0013' }, { lineId: '0014' }, { lineId: '0015' }],
		},
	])
})

it('compares the actual illustrated cast, not covered sprites or offstage speakers, and stops at scene boundaries', () => {
	const input = draft(
		`${first}
@cg cg-waves
: 风起。 #0012
ada: 起风了。 #0013
@cg none
@cg cg-shore
: 雨落。 #0014`,
		`@cg none
ada: 天晴了。 #0015`,
	)
	const cg = input.registry.entries.find((entry) => entry.type === 'cg')
	if (!cg) throw new Error('missing illustration')
	input.registry.entries.push({
		...cg,
		id: 'cg-shore',
		path: 'shore.webp',
		depicts: { characters: ['ada'] },
	})
	const cuts = () => screenDraft(input).findings.filter((f) => f.comparison)
	expect(cuts()).toEqual([])
	cg.depicts = { characters: ['someone'] }
	expect(cuts()).toEqual([])
	cg.depicts = { characters: ['ada/coat'] }
	expect(cuts()).toMatchObject([
		{ from: '0012', comparison: { source: 'cg', actors: ['ada'] } },
		{
			from: '0014',
			comparison: { source: 'cg', actors: ['ada'] },
			context: [{ lineId: '0013' }, { lineId: '0014' }],
		},
	])
	input.range = {
		sceneId: input.scenes[0].sceneId,
		from: '0014',
		through: '0014',
	}
	expect(cuts().map((f) => f.from)).toEqual(['0014'])
})

it.each(['@bg hall/night none', '@wait 1 #0020', '@shadow ada on'])(
	'does not bridge an interrupted or obscured cut: %s',
	(direction) => {
		const input = draft(`${first}
${direction}
@cg cg-waves
: 海浪。 #0012`)
		const cg = input.registry.entries.find((entry) => entry.type === 'cg')
		if (!cg) throw new Error('missing illustration')
		cg.depicts = { characters: ['ada'] }
		expect(screenDraft(input).findings.some((f) => f.comparison)).toBe(
			direction === '@shadow ada on',
		) // a hidden stage does not alter the visible illustration
	},
)
const passage = Array.from(
	{ length: 43 },
	(_, i) => `等到第${i + 1}趟末班车离开，站台上只剩下一只旧皮箱。`,
)
function script(lines: string[], speaker = '', base = 1000) {
	return lines.map((line, i) => `${speaker}: ${line} #${base + i}`).join('\n')
}

it('identifies both exact runs across unrelated scenes without sending a request', async () => {
	const changed = [...passage]
	changed[8] = '列车进站。'
	changed[13] = changed[13].replace('，', '…… ')
	const input = draft(
		`@bg hall/day none\n${script(passage, 'ada')}`,
		first,
		script(changed, '', 2000).replace('#2010', '#2010\n@wait 1 #00ff'),
	)
	await replayScenario(async (h) => {
		const result = await h.call('screening.check', {
			...input,
			workId,
			chapterId,
		})
		expect(result.findings.filter((f) => f.kind === 'replay')).toMatchObject([
			{
				sceneId: '00000003',
				from: '2000',
				through: '2007',
				count: 8,
				earlier: { sceneId: '00000001', from: '1000', through: '1007' },
			},
			{
				sceneId: '00000003',
				from: '2009',
				through: '2042',
				count: 34,
				earlier: { sceneId: '00000001', from: '1009', through: '1042' },
			},
		])
		expect(h.requests).toEqual([])
	})
})

it('projects both ends of a replay but ties dismissal to both complete renditions', () => {
	const input = draft(script(passage), first, script(passage, 'ada', 2000))
	const replay = () =>
		screenDraft(input).findings.find((f) => f.kind === 'replay')
	const original = replay()
	expect(original?.count).toBe(43)
	input.sceneId = '00000001'
	expect(replay()).toBeUndefined()
	input.sceneId = '00000003'
	expect(replay()).toEqual(original)
	input.range = { sceneId: input.sceneId, from: '2010', through: '2011' }
	expect(replay()).toMatchObject({
		key: original?.key,
		from: '2009',
		through: '2012',
		count: 4,
		earlier: { sceneId: '00000001', from: '1009', through: '1012' },
	})
	for (const i of [0, 2]) {
		const before = input.scenes[i].nvs
		input.scenes[i].nvs = before.replace('第40趟', '第 40 趟')
		const changed = replay()
		expect(changed?.count).toBe(4)
		expect(changed?.key).not.toBe(original?.key)
		input.scenes[i].nvs = before
	}
})

it('ignores short exchanges, empty lines, chants, in-scene repeats and matches straddling a cut', () => {
	const short = passage.slice(0, 5)
	const singles = ['好', '走', '嗯', '行', '啊', '哦']
	const separated = [...short, '……', ...short]
	const chant = Array(20).fill(passage[0])
	for (const scenes of [
		[[...passage, ...passage], singles],
		[short, short],
		[singles, singles],
		[separated, separated],
		[chant, chant],
		[passage.slice(0, 7), passage.slice(7, 14), passage.slice(4, 10)],
	]) {
		const result = screenDraft(draft(...scenes.map((lines) => script(lines))))
		expect(result.findings.some((f) => f.kind === 'replay')).toBe(false)
	}
})

it('keeps the longest prior occurrence even with thousands of shared prefixes', () => {
	const refrain = Array.from({ length: 5000 }, (_, i) => passage[i % 3])
	const later = [...refrain, passage[3]]
	const bodies = [refrain, later, later]
	const indexes = new Map<string, number[]>()
	let offset = 0
	const timeline = bodies.flatMap((lines, i) => {
		indexes.set(
			String(i),
			lines.map(() => offset++),
		)
		return lines.map((text) => ({ evidence: { text } }))
	})
	const runs = Array.from(repeatedPassages(timeline, indexes))
	expect(
		runs.map(({ lines, earlier }) => [lines[0], lines.length, earlier]),
	).toEqual([
		[5000, 5000, 0],
		[10001, 5001, 5000],
	])
})

it('checks the selected scene with inherited cast, grouping a voice-over after the implicit location clear', () => {
	const input = draft(
		first,
		`@bg port/day fade 1
ada: 看灯。 #0011
ada: 快看！ #0012
@face ada/cry
ada: 船来了。 #0013`,
	)
	input.sceneId = '00000002'
	const result = screenDraft(input)
	const away = result.findings.filter((f) => f.kind === 'away')
	expect(away).toMatchObject([
		{ from: '0011', through: '0012', count: 2, sceneId: '00000002' },
	])
	expect(away[0].context.map((e) => e.text)).toEqual([
		'等天亮。',
		'看灯。',
		'快看！',
	])
	expect(away[0].context[1].changes).toEqual(['bg', 'hide'])
	expect(result.findings).toContainEqual(
		expect.objectContaining({
			kind: 'placeholder',
			subject: 'ada/coat/cry',
			from: '0013',
		}),
	)
	expect(result.findings.some((f) => f.kind === 'transition')).toBe(true)
	input.scenes[1].nvs = input.scenes[1].nvs.replace('port/day', 'hall/night')
	expect(screenDraft(input).findings.some((f) => f.kind === 'away')).toBe(false)
})
it('distinguishes stale CG from compiler-cleared CG and detects reverted looks even with duplicate scene titles', () => {
	const opening = `${first}
@show ada/dress/neutral center
@cg cg-waves
ada: 再等。 #0012`
	const next = '@show ada/coat/neutral center\nada: 早安。 #0001'
	const issues = (body: string) =>
		screenDraft(draft(opening, body)).findings.map((f) => f.kind)
	expect(issues(next)).not.toContain('covered')
	expect(
		screenDraft(
			draft(`@fg hall/day\n${opening}`, `${next}\n@cg none\n: 天亮。 #0002`),
		).findings.some((f) => f.kind === 'covered'),
	).toBe(false)
	expect(issues(`${next}\n@cg none\n: 天亮。 #0002`)).toEqual(
		expect.arrayContaining(['covered', 'reverted']),
	)
})
it('keeps intentional pauses and black cuts as clues and samples otherwise clean reactions', () => {
	const { findings } = screenDraft(
		draft(`@wait 3 #0001
: 黎明前。 #0002
${first}
: 她转过身。 #0012`),
	)
	expect(findings.map((f) => f.kind)).toEqual(
		expect.arrayContaining(['dark', 'pause', 'sample']),
	)
})
it('projects a long intentional voice-over without changing its dismissal key', () => {
	const lines = Array.from(
		{ length: 8 },
		(_, index) => `ada: 第${index + 1}句。 #000${index + 1}`,
	)
	const input = draft(`@bg hall/day fade 1\n${lines.join('\n')}`)
	const initial = screenDraft(input)
	expect(initial.findings.some((f) => f.kind === 'transition')).toBe(false)
	const original = initial.findings.find((f) => f.kind === 'away')
	expect(original).toMatchObject({ from: '0001', through: '0008', count: 8 })
	input.range = { sceneId: '00000001', from: '0004', through: '0004' }
	const local = screenDraft(input)
	expect(local.checked).toBe(3)
	expect(local.findings.find((f) => f.kind === 'away')).toMatchObject({
		key: original?.key,
		from: '0003',
		through: '0005',
		count: 3,
	})
	input.scenes[0].nvs = input.scenes[0].nvs.replace('第8句', '第八句')
	expect(
		screenDraft(input).findings.find((f) => f.kind === 'away')?.key,
	).not.toBe(original?.key)
})

it('reopens a held black cut when the duration changes, even between the same two bright lines', () => {
	const check = (duration: string) =>
		screenDraft(
			draft(`${first}
@filter brightness value 0
@wait ${duration} #0012
@filter none
ada: 你来了。 #0013`),
		).findings
	const brief = check('2')
	expect(brief.map((f) => f.kind)).toEqual(
		expect.arrayContaining(['dark', 'pause']),
	)
	for (const kind of ['dark', 'pause']) {
		const before = brief.find((f) => f.kind === kind)
		expect(before?.from).toBe('0013')
		expect(check('20').find((f) => f.kind === kind)?.key).not.toBe(before?.key)
	}
	expect(check('0').some((f) => f.kind === 'dark' || f.kind === 'pause')).toBe(
		false,
	)
})
it('ties dismissed findings to visible assets and nearby evidence, not edits outside that range', () => {
	const input = draft(
		`${first}\n@face ada/cry\nada: 你来了。 #0012\n@face ada/neutral\n: 她笑了。 #0013\n: 夜深了。 #0014`,
	)
	const key = () =>
		screenDraft(input).findings.find((f) => f.kind === 'placeholder')?.key
	const before = key()
	expect(before).toBeTruthy()
	input.scenes[0].nvs = input.scenes[0].nvs.replace('夜深了', '夜浅了')
	expect(key()).toBe(before)
	input.registry.entries[5].path = 'repainted.webp'
	expect(key()).not.toBe(before)
	input.range = { sceneId: '00000001', from: '0014', through: '0014' }
	expect(screenDraft(input).checked).toBe(2)
	expect(key()).toBeUndefined()
	input.range.from = 'ffff'
	expect(() => screenDraft(input)).toThrow()
})
