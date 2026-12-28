import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { formatVersion, projectFiles } from '@novelive/format/model'
import { afterEach, expect, it } from 'vitest'
import type {
	DirectionOp,
	DirectionRequest,
} from '../../../packages/creator/src/contract'
import { directionContext } from '../../../packages/creator/src/domain/direction'
import { writePreferences } from '../../../packages/creator/src/domain/settings'
import {
	crewHarness,
	makeProject,
	volumeId,
} from '../../fixtures/crew-decisions'
import { kernelRequest, textSse } from '../../fixtures/kernel-sse'
import { workA as workId } from '../../fixtures/work-packages/series'

const chapterId = 'ch-1',
	sceneId = '22222222'
const neutral = 'ada/dress/neutral',
	smile = 'ada/dress/smile'
const focus: DirectionOp = {
	op: 'focus',
	target: 'ada',
	atLineId: 'b001',
	untilLineId: 'b002',
	pace: 'slow',
}
const impact: DirectionOp = {
	op: 'impact',
	atLineId: 'b002',
	strength: 0.6,
	duration: 0.25,
}
const reply = {
	reason: '先看听者，停在改口处。',
	needArt: [],
	groups: [
		{ reason: '推近后恢复', ops: [focus] },
		{ reason: '落地时冲击', ops: [impact] },
	],
}
const cleanup: (() => Promise<void>)[] = []
afterEach(async () => {
	for (const close of cleanup.splice(0).reverse()) await close()
})
async function fixture(answer: () => unknown = () => reply) {
	const root = await mkdtemp(join(tmpdir(), 'nl-direction-'))
	const project = await makeProject(join(root, 'work'), workId, 1)
	cleanup.push(async () => {
		project.close()
		await rm(root, { recursive: true, force: true })
	})
	const record = project.store.getChapter(workId, chapterId)
	if (!record) throw new Error('缺少测试章节')
	const entries = [
		neutral,
		smile,
		'hall/day',
		'road/day',
		'cg-hall',
		'left/dress/neutral',
	].map((id, i) => ({
		id,
		type: (
			[
				'character',
				'expression',
				'location',
				'location',
				'cg',
				'character',
			] as const
		)[i],
		aliases: [],
		status: 'drawn' as const,
		path: `media/${i}.png`,
	}))
	await project.write(
		projectFiles.assetRegistry({ level: 'work', volumeId, workId }),
		{ formatVersion, entries },
	)
	for (const entry of entries)
		await project.writeFile(entry.path, Buffer.from(entry.id))
	const roles: string[] = []
	const app = crewHarness(root, 'record', new Map([[workId, project]]), {
		beforeModel: async (_, role) => {
			roles.push(role)
		},
		offlineTurn: () => textSse(answer()),
	})
	cleanup.push(() => app.shutdown())
	const scenes = [
		{
			sceneId: '11111111',
			nvs: `scene 前场\nsource p0001-p0001\n@bg hall/day\n@show ${neutral} left transition fade\n@move left right\n@zoom 1.35 target left\n: 回过头去。 #a001\n`,
		},
		{
			sceneId,
			nvs: 'scene 当前草稿\r\nsource p0001-p0001\r\n@bg hall/day\r\n\r\n: 改口了。 #b001\r\n: 杯子落地。 #b002\r\n: 静了一瞬。 #b003\r\n',
		},
		{
			sceneId: '33333333',
			nvs: 'scene 下一场\nsource p0001-p0001\n: 她没作声。 #c001\n',
		},
	].map((s) => ({ ...s, sourceIds: ['p0001'] }))
	const draft: DirectionRequest = {
		workId,
		chapterId,
		baseRevision: record.revision,
		scenes,
		sceneId,
		fromLineId: 'b001',
		toLineId: 'b002',
	}
	const manual = (...ops: DirectionOp[]) =>
		app.call('direction.propose', { ...draft, manual: ops })
	return { ...app, project, draft, roles, manual, record }
}

it('asks the director about the dirty selection, restores the previous zoom at the actual visual slot, and previews a subset without writing', async () => {
	const { call, draft, requests, roles, project, record } = await fixture()
	const source = projectFiles.scene(record, '12345678')
	const saved = await project.readFile(source)
	const proposal = await call('direction.propose', {
		...draft,
		instruction: '只在改口时拉近',
	})
	expect(roles).toEqual(['director'])
	const request = kernelRequest(JSON.parse(requests[0]))
	expect(request.tools).toEqual([])
	expect(request.text).toContain('只在改口时拉近')
	expect(request.text).toContain('改口了。')
	expect(request.text).toContain('回过头去。')
	expect(request.text).toContain('她没作声。')
	expect(request.text).toContain(smile)
	expect(proposal.scenes[1].nvs).toContain('@shake strength 0.6 duration 0.25')
	const { scenes } = await call('direction.preview', {
		...draft,
		basis: proposal.basis,
		groups: [proposal.groups[0]],
	})
	expect(scenes[1].nvs).toBe(
		draft.scenes[1].nvs
			.replace(': 改口', '@zoom 1.18 target right duration 0.8\r\n: 改口')
			.replace(': 杯子', '@zoom 1.35 target left duration 0.8\r\n: 杯子'),
	)
	expect(scenes[0]).toEqual(draft.scenes[0])
	expect(scenes[2]).toEqual(draft.scenes[2])
	expect(proposal.groups[0].changes[0].before).toEqual(['@bg hall/day'])
	expect(proposal.groups[0].influence).toBeUndefined()
	expect(requests).toHaveLength(1)
	expect(await project.readFile(source)).toEqual(saved)
	expect(project.store.getChapter(workId, chapterId)?.revision).toBe(
		record.revision,
	)
	expect(project.store.listAssets(workId)).toEqual([])
})

it('previews only existing art until the proposed cutaway is ready and keeps one dependency for both uses', async () => {
	const need = {
		assetId: 'cg-broken',
		kind: 'cg',
		name: '碎杯',
		baseAssetId: 'cg-hall',
		description: '杯子摔碎，碎片散在地上。',
		reason: '走廊远景看不清碎片。',
	}
	const insert = (atLineId: string, untilLineId: string) => ({
		reason: '交代碎片位置',
		ops: [{ op: 'cg', asset: need.assetId, atLineId, untilLineId }],
	})
	const { draft, call, project } = await fixture(() => ({
		reason: '交代动作后果',
		needArt: [need],
		groups: [
			insert('b001', 'b002'),
			insert('b002', 'b003'),
			{ reason: '冲击', ops: [impact] },
		],
	}))
	const proposal = await call('direction.propose', draft)
	const [target] = proposal.needArt
	expect(target.lineIds).toEqual(['b001', 'b002'])
	expect(target.assetId).not.toBe(need.assetId)
	expect(proposal.groups.map((g) => g.artId)).toEqual([
		target.assetId,
		target.assetId,
		undefined,
	])
	expect(proposal.scenes[1].nvs).not.toContain('@cg')
	expect(proposal.scenes[1].nvs).toContain('@shake')
	await expect(
		call('direction.preview', {
			...draft,
			basis: proposal.basis,
			groups: [proposal.groups[0]],
		}),
	).rejects.toThrow()
	expect(project.store.listAssets(workId)).toEqual([])
})

it('restores a prior illustration at the end boundary and refuses speculative work beyond the selection', async () => {
	const { draft, manual, call } = await fixture(() => ({
		reason: '只改这一句',
		needArt: [
			{
				assetId: 'cg-window',
				kind: 'cg',
				name: '窗外',
				description: '三人在窗前',
				reason: '窗外是空的',
			},
		],
		groups: [
			{
				reason: '三人靠近',
				ops: [{ op: 'cg', asset: 'cg-window', atLineId: 'b002' }],
			},
		],
	}))
	const result = await manual({
		op: 'cg',
		asset: 'cg-hall',
		atLineId: 'b001',
		untilLineId: 'b003',
	})
	expect(result.scenes[1].nvs).toContain('@cg none\r\n: 静了一瞬。')
	expect(result.groups[0].influence).toBeUndefined()
	await expect(call('direction.propose', draft)).rejects.toMatchObject({
		message: expect.stringContaining('选段外'),
	})
	draft.scenes[1].nvs = draft.scenes[1].nvs.replace(
		': 静了',
		'@cg none\r\n: 静了',
	)
	const cut = await manual({
		op: 'cg',
		asset: 'cg-hall',
		atLineId: 'b002',
		untilLineId: 'b003',
	})
	expect(cut.scenes[1].nvs).toBe(
		draft.scenes[1].nvs.replace(': 杯子', '@cg cg-hall\r\n: 杯子'),
	)
})

it('does not let a new illustration suppress dismissal of a carried one before the selection', async () => {
	const { draft, manual } = await fixture()
	draft.scenes[0].nvs = draft.scenes[0].nvs.replace(
		': 回过头',
		'@cg cg-hall\n: 回过头',
	)
	draft.fromLineId = 'b002'
	await expect(
		manual({
			op: 'cg',
			asset: 'cg-hall',
			atLineId: 'b002',
			untilLineId: 'b003',
		}),
	).rejects.toMatchObject({ message: expect.stringContaining('选段前') })
})

it('preserves no-change replies; disabled directing does not block local editing or start a second request', async () => {
	const answer = {
		reason: '沉默是有意的。',
		needArt: [],
		groups: [],
	}
	const { call, draft, manual, project, requests } = await fixture(() => answer)
	expect(await call('direction.propose', draft)).toMatchObject({
		...answer,
		scenes: draft.scenes,
	})
	writePreferences(project, workId, {
		roleOverrides: { director: { toolPermissions: { art_direct: false } } },
	})
	await expect(call('direction.propose', draft)).rejects.toMatchObject({
		message: expect.stringContaining('art_direct'),
	})
	const { scenes } = await manual({
		op: 'adjust',
		atLineId: 'b001',
		replace: { lineId: 'b001', index: 0 },
		transition: 'dissolve',
		duration: 0.7,
	})
	expect(scenes[1].nvs).toContain(
		'@bg hall/day transition dissolve duration 0.7',
	)
	expect(requests).toHaveLength(1)
})

it('restores a concealed identity after a bounded manual exit', async () => {
	const { draft, manual, project } = await fixture()
	draft.scenes[0].nvs = draft.scenes[0].nvs.replace(
		'@move',
		'@shadow ada on\n@move',
	)
	const exit = await manual({
		op: 'exit',
		atLineId: 'b001',
		target: 'ada',
		untilLineId: 'b002',
	})
	const { selection } = await directionContext(project, {
		...draft,
		scenes: exit.scenes,
	})
	expect(selection.lines[0].stage.sprites.left).toBeUndefined()
	expect(selection.lines[1].stage.sprites.left).toMatchObject({
		shadow: true,
		transform: { x: 720 },
	})
	expect(exit.groups[0].influence).toBeUndefined()
})

it('shows downstream influence, restores expressions and exits, and accepts a bounded single sentence', async () => {
	const { manual, draft, call } = await fixture()
	draft.toLineId = draft.fromLineId
	const expression: DirectionOp = {
		op: 'expression',
		atLineId: 'b001',
		target: 'ada',
		asset: smile,
	}
	const changed = await manual(expression)
	expect(changed.groups[0].influence).toEqual({
		sceneId: '33333333',
		lineId: 'c001',
	})
	const bounded = await manual({ ...expression, untilLineId: 'b002' })
	expect(bounded.scenes[1].nvs).toContain(`@face ${neutral}\r\n: 杯子`)
	expect(bounded.groups[0].influence).toBeUndefined()
	const exit = await manual({
		op: 'exit',
		atLineId: 'b001',
		target: 'ada',
		transition: 'fade',
		untilLineId: 'b002',
	})
	expect(exit.scenes[1].nvs).toContain(
		`@show ${neutral} left transition fade\r\n@move left right duration 0`,
	)
	expect(exit.groups[0].influence).toBeUndefined()
	const pause = await manual({ op: 'pause', atLineId: 'b001', duration: 0.45 })
	expect(pause.scenes[1].nvs).toMatch(/@wait 0\.45 #[a-f0-9]{4}\r\n: 改口/)
	expect(
		(
			await call('direction.preview', {
				...draft,
				basis: pause.basis,
				groups: pause.groups,
			})
		).scenes,
	).toEqual(pause.scenes)
})

it('never guesses anchors, targets, assets, or a reset across an existing camera change', async () => {
	const { manual, draft, requests } = await fixture()
	for (const op of [
		{ ...focus, atLineId: 'a001' },
		{ ...focus, target: 'ghost' },
		{ ...focus, untilLineId: 'b001' },
		{ op: 'expression', atLineId: 'b001', asset: 'ada/dress/missing' },
		{ op: 'remove', atLineId: 'b001', replace: { lineId: 'b001', index: 1 } },
	] as DirectionOp[])
		await expect(manual(op)).rejects.toBeDefined()
	draft.scenes[1].nvs = draft.scenes[1].nvs.replace(
		': 杯子',
		'@zoom 1.5 target center\r\n: 杯子',
	)
	await expect(manual({ ...focus, untilLineId: 'b003' })).rejects.toMatchObject(
		{ message: expect.stringContaining('已有运镜') },
	)
	draft.scenes[1].nvs = draft.scenes[1].nvs.replace('hall/day', 'road/day')
	await expect(manual(focus)).rejects.toMatchObject({
		message: expect.stringContaining('焦点人物'),
	})
	const entrance = await manual({
		op: 'enter',
		atLineId: 'b001',
		slot: 'center',
		asset: neutral,
		transition: 'fade',
	})
	expect(entrance.scenes[1].nvs).toContain(
		`@show ${neutral} center transition fade`,
	)
	expect(entrance.scenes[1].nvs).not.toContain('@hide')
	expect(requests).toEqual([])
})

it('moves and removes only the addressed native cue, keeping a reset ahead of an existing shot', async () => {
	const { manual, draft } = await fixture()
	draft.scenes[1].nvs = draft.scenes[1].nvs
		.replace(': 改口', '@shake strength 0.2\r\n: 改口')
		.replace(': 杯子', '@zoom 1.5 target center\r\n: 杯子')
	const replace = { lineId: 'b001', index: 1 }
	const moved = await manual({
		op: 'adjust',
		replace,
		atLineId: 'b002',
		duration: 0.5,
	})
	expect(moved.scenes[1].nvs).toBe(
		draft.scenes[1].nvs
			.replace('@shake strength 0.2\r\n', '')
			.replace(': 杯子', '@shake strength 0.2 duration 0.5\r\n: 杯子'),
	)
	const removed = await manual({ op: 'remove', atLineId: 'b001', replace })
	expect(removed.scenes[1].nvs).toBe(
		draft.scenes[1].nvs.replace('@shake strength 0.2\r\n', ''),
	)
	const reset = await manual({
		op: 'reset',
		atLineId: 'b001',
		untilLineId: 'b002',
	})
	expect(reset.scenes[1].nvs).toContain(
		'@zoom 1.35 target left duration 0.4\r\n@zoom 1.5 target center',
	)
	expect(reset.groups[0].influence).toBeUndefined()
})

it('rejects untrusted model output and a revision moving while the director answers', async () => {
	let respond: () => unknown = () => ({
		...reply,
		groups: [
			{
				reason: '替换越界',
				ops: [{ ...impact, replace: { lineId: 'b003', index: 0 } }],
			},
		],
	})
	const { call, draft, project, record } = await fixture(() => respond())
	await expect(call('direction.propose', draft)).rejects.toMatchObject({
		message: expect.stringContaining('选段'),
	})
	respond = () => ({
		...reply,
		groups: [{ reason: '非法动作', ops: [{ op: 'paint', atLineId: 'b001' }] }],
	})
	await expect(call('direction.propose', draft)).rejects.toMatchObject({
		message: expect.stringContaining('格式'),
	})
	respond = () => {
		project.store.upsertChapter({ ...record, revision: record.revision + 1 })
		return reply
	}
	await expect(call('direction.propose', draft)).rejects.toMatchObject({
		message: expect.stringContaining('修订'),
	})
})

it('does not focus through a CG or automatically restore over an occupied slot', async () => {
	const { manual, draft } = await fixture()
	const original = draft.scenes[1].nvs
	draft.scenes[1].nvs = original.replace(': 改口', '@cg cg-hall\r\n: 改口')
	await expect(manual(focus)).rejects.toMatchObject({
		message: expect.stringContaining('CG'),
	})
	draft.scenes[1].nvs = original.replace(
		': 杯子',
		`@show ${neutral} left\r\n: 杯子`,
	)
	await expect(
		manual({
			op: 'exit',
			target: 'ada',
			atLineId: 'b001',
			untilLineId: 'b003',
		}),
	).rejects.toMatchObject({ message: expect.stringContaining('站位') })
})

it('guards the projected portrait, not its original slot, and distinguishes a silhouette from a face', async () => {
	const { manual, draft } = await fixture()
	const original = draft.scenes[1].nvs
	const expression: DirectionOp = {
		op: 'expression',
		atLineId: 'b001',
		asset: smile,
	}
	for (const cue of [
		'@fg cg-hall',
		'@show left/dress/neutral right',
		'@filter brightness value 0',
	]) {
		draft.scenes[1].nvs = original.replace(': 改口', `${cue}\r\n: 改口`)
		for (const op of [focus, expression])
			await expect(manual(op)).rejects.toMatchObject({
				message: expect.stringContaining('遮挡'),
			})
	}
	draft.scenes[1].nvs = original.replace(': 改口', '@shadow ada on\r\n: 改口')
	await expect(manual(expression)).rejects.toMatchObject({
		message: expect.stringContaining('遮挡'),
	})
	expect((await manual(focus)).scenes[1].nvs).toContain(
		'@zoom 1.18 target right',
	)
	draft.scenes[1].nvs = original
	draft.scenes[0].nvs = draft.scenes[0].nvs.replace('1.35', '2')
	await expect(manual(expression)).rejects.toMatchObject({
		message: expect.stringContaining('遮挡'),
	})
})

it('allows an entrance and focus as one group; separately selected pauses retain their IDs', async () => {
	const pauses = {
		reason: '给反应留白',
		needArt: [],
		groups: ['b001', 'b002'].map((atLineId) => ({
			reason: '停顿',
			ops: [{ op: 'pause', atLineId, duration: 0.3 }],
		})),
	}
	const { manual, draft, call } = await fixture(() => pauses)
	draft.scenes[1].nvs = draft.scenes[1].nvs.replace('hall/day', 'road/day')
	const paired = await manual(
		{ op: 'enter', atLineId: 'b001', slot: 'center', asset: neutral },
		focus,
	)
	expect(paired.scenes[1].nvs).toContain(
		`@show ${neutral} center\r\n@zoom 1.18 target center`,
	)
	const { groups, basis } = await call('direction.propose', draft)
	const picked = await call('direction.preview', {
		...draft,
		basis,
		groups: [groups[1]],
	})
	expect(picked.scenes[1].nvs).toContain(groups[1].changes[0].after[0])
	expect(picked.scenes[1].nvs).not.toContain(groups[0].changes[0].after.at(-1))
})

it('retimes a native shot only if its path and destination are clear', async () => {
	const { manual, draft } = await fixture()
	const original = draft.scenes[1].nvs
	draft.toLineId = 'b003'
	const replace = { lineId: 'b001', index: 1 }
	const move: DirectionOp = {
		op: 'adjust',
		atLineId: 'b002',
		replace,
		duration: 0.7,
	}
	for (const cue of ['@zoom 1.4 target right', '@camera push-in']) {
		const start = original.replace(': 改口', `${cue}\r\n: 改口`)
		draft.scenes[1].nvs = start.replace(
			': 杯子',
			'@zoom 1.1 target center\r\n: 杯子',
		)
		await expect(manual(move)).rejects.toMatchObject({
			message: expect.stringContaining('已有运镜'),
		})
		await expect(manual({ ...move, atLineId: 'b003' })).rejects.toMatchObject({
			message: expect.stringContaining('已有运镜'),
		})
		const adjusted = await manual({ ...move, atLineId: 'b001' })
		expect(adjusted.scenes[1].nvs).toBe(
			draft.scenes[1].nvs.replace(cue, `${cue} duration 0.7`),
		)
		draft.scenes[1].nvs = start
		const moved = await manual(move)
		expect(moved.scenes[1].nvs).toBe(
			original.replace(': 杯子', `${cue} duration 0.7\r\n: 杯子`),
		)
	}
	draft.scenes[1].nvs = original
		.replace(': 改口', '@zoom 1.4 target right\r\n: 改口')
		.replace(': 杯子', '@hide ada\r\n: 杯子')
	await expect(manual(move)).rejects.toMatchObject({
		message: expect.stringContaining('焦点人物'),
	})
	draft.scenes[0].nvs = draft.scenes[0].nvs.replace('1.35', '2')
	await expect(manual(move)).rejects.toMatchObject({
		message: expect.stringContaining('焦点人物'),
	})
	draft.scenes[1].nvs = draft.scenes[1].nvs.replace('@hide ada\r\n', '')
	expect((await manual(move)).scenes[1].nvs).toContain(
		'@zoom 1.4 target right duration 0.7\r\n: 杯子',
	)
})

it('validates the effective start and whole range when a timed wait is replaced or removed', async () => {
	const { manual, draft } = await fixture()
	const original = draft.scenes[1].nvs.replace(
		': 改口',
		'@wait 0.3 #b000\r\n: 改口',
	)
	draft.fromLineId = 'b000'
	const replace = { lineId: 'b000', index: -1 }
	const bounded: DirectionOp = {
		...focus,
		atLineId: 'b000',
		replace,
		untilLineId: 'b003',
	}
	for (const cue of [': 改口', ': 杯子']) {
		draft.scenes[1].nvs = original.replace(cue, `@camera sway\r\n${cue}`)
		await expect(manual(bounded)).rejects.toMatchObject({
			message: expect.stringContaining('已有运镜'),
		})
		await expect(
			manual({ ...focus, replace, untilLineId: 'b003' }),
		).rejects.toMatchObject({ message: expect.stringContaining('已有运镜') })
	}
	draft.scenes[1].nvs = original.replace(': 杯子', '@hide ada\r\n: 杯子')
	await expect(manual(bounded)).rejects.toMatchObject({
		message: expect.stringContaining('焦点人物'),
	})
	draft.scenes[1].nvs = original.replace(': 静了', '@camera push-in\r\n: 静了')
	const valid = await manual(bounded)
	expect(valid.scenes[1].nvs).toBe(
		draft.scenes[1].nvs
			.replace('@wait 0.3 #b000', '@zoom 1.18 target right duration 0.8')
			.replace(
				'@camera push-in',
				'@zoom 1.35 target left duration 0.8\r\n@camera push-in',
			),
	)
})

it('does not let an unrelated in-place replacement bypass a native shot, or let separate groups mask one another', async () => {
	const { manual, draft, call } = await fixture(() => ({
		...reply,
		groups: [
			{ reason: '聚焦', ops: [focus] },
			{ reason: '同时复位', ops: [{ op: 'reset', atLineId: 'b001' }] },
		],
	}))
	await expect(call('direction.propose', draft)).rejects.toMatchObject({
		message: expect.stringContaining('已有运镜'),
	})
	draft.scenes[1].nvs = draft.scenes[1].nvs.replace(
		': 改口',
		'@zoom 1.2 target center\r\n@shake\r\n: 改口',
	)
	await expect(
		manual({ ...focus, replace: { lineId: 'b001', index: 2 } }),
	).rejects.toMatchObject({ message: expect.stringContaining('已有运镜') })
	const adjusted = await manual({
		...focus,
		replace: { lineId: 'b001', index: 1 },
	})
	expect(adjusted.scenes[1].nvs).toContain(
		'@zoom 1.18 target right duration 0.8\r\n@shake',
	)
})

it('人物编号与站位重名时，临时登场和退场都保留邻座与原有取景', async () => {
	const { project, draft, manual } = await fixture()
	const { selection } = await directionContext(project, draft)
	const inCenter = 'left/dress/neutral'
	const show: DirectionOp = {
		op: 'enter',
		asset: inCenter,
		slot: 'center',
		atLineId: 'b001',
	}
	const result = await manual({ ...show, untilLineId: 'b002' })
	const after = (
		await directionContext(project, { ...draft, scenes: result.scenes })
	).selection
	expect(after.lines[0].stage.sprites.center?.assetId).toBe(inCenter)
	expect(after.lines[1].stage).toEqual(selection.lines[1].stage)
	expect(result.groups[0].influence).toBeUndefined()
	draft.scenes = (await manual(show)).scenes
	const exit = await manual({ op: 'exit', target: 'left', atLineId: 'b002' })
	const restored = (
		await directionContext(project, { ...draft, scenes: exit.scenes })
	).selection
	expect(restored.lines[1].stage).toEqual(selection.lines[1].stage)
})

it('rejects changed drafts, replaced art, and newer chapter revisions before adoption', async () => {
	const { manual, draft, call, record, project } = await fixture()
	const { basis, groups } = await manual(focus)
	const preview = () => call('direction.preview', { ...draft, basis, groups })
	const previous = draft.scenes[0].nvs
	draft.scenes[0].nvs = previous.replace('回过头去', '摇头')
	await expect(preview()).rejects.toMatchObject({
		message: expect.stringContaining('改变'),
	})
	draft.scenes[0].nvs = previous
	await project.writeFile('media/0.png', 'different bytes')
	await expect(preview()).rejects.toMatchObject({
		message: expect.stringContaining('改变'),
	})
	project.store.upsertChapter({ ...record, revision: record.revision + 1 })
	await expect(preview()).rejects.toMatchObject({
		message: expect.stringContaining('修订'),
	})
})
