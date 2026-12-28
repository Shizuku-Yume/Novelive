import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { formatVersion, projectFiles } from '@novelive/format/model'
import { expect, it, onTestFinished, vi } from 'vitest'
import {
	bindQueuedInput,
	recoverInterruptedSession,
} from '../../../packages/creator/src/agent-runtime'
import { createArtDirectTool } from '../../../packages/creator/src/crew/tools/art/direct'
import { screenDraft } from '../../../packages/creator/src/crew/tools/art/screening'
import { DirectDelivery } from '../../../packages/creator/src/crew/workflow/plan/dispatch'
import { directPrompt } from '../../../packages/creator/src/crew/workflow/steps/direct'
import { ExecutionStore } from '../../../packages/creator/src/domain/execution'
import { DomainProject } from '../../../packages/creator/src/domain/project'
import {
	type Narration,
	readVisiblePlan,
	type VisibleChange,
	visibleLineKeys,
} from '../../../packages/creator/src/domain/screening'
import { makeProject } from '../../fixtures/crew-decisions'
import { chapterId, ref, sceneId, volumeId, workId } from '../../fixtures/v8-k6'

const next = '87654321'
const hall = 'hall/day'
const ada = 'ada/coat/neutral'
const ben = 'ben/coat/neutral'
const eve = 'eve/coat/neutral'
const bg = { op: 'bg', asset: hall, atLineId: '' } as const
const show = { op: 'show', asset: ada, slot: 'left', atLineId: '' } as const
const guest = {
	id: eve,
	kind: 'character',
	name: '来客',
	description: '灰色外衣',
} as const

async function fixture(
	bodies: Record<string, string>,
	facts: VisibleChange[] = [],
	narration: Narration[] = [],
) {
	const root = await mkdtemp(join(tmpdir(), 'nl-direct-visible-'))
	let project = await makeProject(join(root, 'project'), workId, 1)
	onTestFinished(async () => {
		project.close()
		await rm(root, { recursive: true, force: true })
	})
	const ids = Object.keys(bodies)
	const chapter = await project.read(projectFiles.chapter(ref))
	await project.write(projectFiles.chapter(ref), { ...chapter, sceneIds: ids })
	const keys = new Map<string, Record<string, string>>()
	for (const [id, body] of Object.entries(bodies)) {
		const source = `scene 门外\nsource p0001-p0001\n\n${body}\n`
		await project.writeFile(projectFiles.scene(ref, id), source)
		keys.set(id, visibleLineKeys(source))
	}
	await project.write(
		projectFiles.assetRegistry({ level: 'work', volumeId, workId }),
		{
			formatVersion,
			entries: [hall, ada, ben].map((id) => ({
				id,
				type: id === hall ? ('location' as const) : ('character' as const),
				status: 'drawn' as const,
				path: `media/${id}.png`,
				aliases: [],
			})),
		},
	)
	const session = (role: 'director' | 'reviewer') =>
		project.store.createSession({
			workId,
			role,
			anchorKind: 'chapter',
			anchorId: chapterId,
			origin: 'pipeline',
			title: role,
		}).sessionId
	if (facts.length || narration.length)
		project.store.appendSessionEntry({
			sessionId: session('reviewer'),
			kind: 'tool',
			actor: 'reviewer',
			content: {
				message: {
					role: 'toolResult',
					toolName: 'review_submit',
					details: {
						chapterId,
						ok: true,
						record: {
							chapterId,
							narration: narration.map((fact) => ({
								...fact,
								lineKey: keys.get(fact.sceneId)?.[fact.lineId],
							})),
							visibleChanges: facts.map((fact) => ({
								...fact,
								lineKey: keys.get(fact.sceneId)?.[fact.lineId],
							})),
						},
					},
				},
			},
		})
	const sessionId = session('director')
	let direction = new DirectDelivery(chapterId, ids, true)
	const director = () =>
		createArtDirectTool({
			project,
			workId,
			volumeId,
			role: 'director',
			sessionId,
			direction,
		})
	let tool = director()
	const source = async (id = sceneId) =>
		(await project.readFile(projectFiles.scene(ref, id))).toString()
	return {
		get project() {
			return project
		},
		sessionId,
		get tool() {
			return tool
		},
		get direction() {
			return direction
		},
		source,
		async reopen() {
			project.close()
			project = await DomainProject.open(join(root, 'project'))
			direction = this.resume()
			tool = director()
			return project
		},
		resume() {
			const resumed = new DirectDelivery(chapterId, ids, true)
			resumed.restore(
				project.store
					.listSessionEntries(sessionId)
					.map((e) => e.content.message),
			)
			return resumed
		},
		prompt: () => directPrompt(project, project.store.listChapters(workId)[0]),
		async submit(...scenes: Parameters<typeof tool.execute>[1]['scenes']) {
			const result = await tool.execute('direct', {
				chapterId,
				summary: '随剧情调度。',
				scenes,
			})
			project.store.appendSessionEntry({
				sessionId,
				kind: 'tool',
				actor: 'director',
				content: {
					message: { role: 'toolResult', toolName: 'art_direct', ...result },
				},
			})
			return result
		},
		async plan() {
			return readVisiblePlan(
				project,
				workId,
				chapterId,
				await Promise.all(
					ids.map(async (sceneId) => ({ sceneId, nvs: await source(sceneId) })),
				),
			)
		},
	}
}

const departing = {
	kind: 'cg' as const,
	id: 'cg-door',
	name: '门口',
	description: '来客穿门而出',
	characters: ['ada'],
}
const open = { op: 'cg' as const, asset: departing.id, atLineId: 'bbbb' }
const close = { op: 'cg' as const, asset: 'none', atLineId: 'cccc' }
const leave = { lineId: 'bbbb', mode: 'return' as const, absent: ['ada'] }
const hide = { op: 'hide' as const, target: 'ada', atLineId: 'cccc' }

async function drawnRegistry(project: DomainProject) {
	const registry = await project.read(
		projectFiles.assetRegistry({ level: 'work', volumeId, workId }),
	)
	registry.entries.push({
		id: departing.id,
		type: 'cg',
		status: 'drawn',
		path: 'media/door.png',
		aliases: [],
		depicts: { characters: ['ada'] },
	})
	return registry
}

it('自动交付先查事件去向，再核对被遮住的旧人和切回后第二句；明确回场可重现', async () => {
	const h = await fixture({
		[sceneId]:
			': 他还在。 #aaaa\n: 他推门而出。 #bbbb\n: 门关着。 #cccc\n: 他又回来了。 #dddd',
	})
	const input = {
		sceneId,
		directives: [bg, show, open, close],
		newAssets: [departing],
	}
	const missing = await h.submit(input)
	expect(missing.content[0]).toMatchObject({
		text: expect.stringContaining('aftermath'),
	})
	const stale = await h.submit({ ...input, aftermath: [leave] })
	expect(stale.content[0]).toMatchObject({
		text: expect.stringMatching(/#cccc.*ada/),
	})
	const directives = [...input.directives, hide, { ...show, atLineId: 'dddd' }]
	const second = await h.submit({ ...input, directives, aftermath: [leave] })
	expect(second.content[0]).toMatchObject({
		text: expect.stringMatching(/#dddd.*ada/),
	})
	expect(h.project.store.getAsset(workId, departing.id)).toBeFalsy()
	expect(await h.source()).not.toContain('@cg')
	const ok = await h.submit({
		...input,
		directives,
		aftermath: [{ ...leave, resumeLineId: 'dddd' }],
	})
	expect(ok.isError, JSON.stringify(ok.content)).not.toBeTruthy()
	expect((await h.plan()).aftermath).toMatchObject([
		{
			sceneId,
			asset: departing.id,
			landing: { sceneId, lineId: 'cccc', images: [hall] },
		},
	])
	const registry = await drawnRegistry(h.project)
	const check = (nvs: string) =>
		screenDraft(
			{
				workId,
				chapterId,
				paragraphIds: ['p0001'],
				speakerNames: {},
				customMarks: [],
				registry,
				scenes: [{ sceneId, nvs }],
			},
			h.project,
		).findings.filter((f) => f.kind === 'state')
	const source = await h.source()
	expect(check(source)).toEqual([])
	const changed = source.replace('他又回来了', '仍旧空无一人')
	expect(check(changed)).toMatchObject([{ from: 'dddd' }])
	await h.project.writeFile(projectFiles.scene(ref, sceneId), changed)
	h.direction.revising = true
	const empty = { sceneId, directives: [] }
	const rejected = await h.submit(empty)
	expect(rejected.content[0]).toMatchObject({
		text: expect.stringMatching(/#dddd.*ada/),
	})
	await h.reopen()
	expect(h.direction.remaining).toEqual(new Set([sceneId]))
	expect((await h.submit(empty)).isError).toBe(true)
	expect(check(await h.source())).toMatchObject([{ from: 'dddd' }])
	const revised = source.replace('他又回来了', '他折返门内')
	await h.project.writeFile(projectFiles.scene(ref, sceneId), revised)
	const replacement = await h.submit({
		...empty,
		aftermath: [{ ...leave, resumeLineId: 'dddd' }],
	})
	expect(
		replacement.isError,
		JSON.stringify(replacement.content),
	).not.toBeTruthy()
	await h.reopen()
	expect(check(await h.source())).toEqual([])
	expect(check(source)).toMatchObject([{ from: 'dddd' }])
})

it('切回后的下一句跨场首次绑定，重开后同编号换说话人不得续用许可', async () => {
	const h = await fixture({
		[sceneId]: ': 他还在。 #aaaa\n: 他出了门。 #bbbb\n: 门关着。 #cccc',
		[next]: 'ada: 我回来了。 #dddd',
	})
	const first = await h.submit({
		sceneId,
		directives: [bg, show, open, close, hide],
		newAssets: [departing],
		aftermath: [{ ...leave, resumeLineId: 'dddd' }],
	})
	expect(first.isError, JSON.stringify(first.content)).not.toBeTruthy()
	await h.reopen()
	const second = await h.submit({
		sceneId: next,
		directives: [show, { ...show, asset: ben, slot: 'right' }],
	})
	expect(second.isError, JSON.stringify(second.content)).not.toBeTruthy()
	await h.reopen()
	const original = await h.source(next)
	const revised = original.replace('ada:', 'ben:')
	const registry = await drawnRegistry(h.project)
	const prior = await h.source()
	const check = (nvs: string) =>
		screenDraft(
			{
				workId,
				chapterId,
				paragraphIds: ['p0001'],
				speakerNames: { ada: '来客', ben: '主人' },
				customMarks: [],
				registry,
				scenes: [
					{ sceneId, nvs: prior },
					{ sceneId: next, nvs },
				],
			},
			h.project,
		).findings.filter((f) => f.kind === 'state')
	expect(check(original)).toEqual([])
	await h.project.writeFile(projectFiles.scene(ref, next), revised)
	h.direction.revising = true
	const rejected = await h.submit({ sceneId: next, directives: [] })
	expect(rejected.content[0]).toMatchObject({
		text: expect.stringMatching(/#dddd.*ada/),
	})
	const partial = await h.submit({ sceneId, directives: [] })
	expect(partial.isError, JSON.stringify(partial.content)).not.toBeTruthy()
	await h.reopen()
	expect(check(original)).toEqual([])
	expect((await h.submit({ sceneId: next, directives: [] })).isError).toBe(true)
	expect(check(await h.source(next))).toMatchObject([
		{ sceneId: next, from: 'dddd' },
	])
})

it('跨场接续从实际指令取落点，重开后按草稿的第二拍、图片内容和原句校验', async () => {
	const h = await fixture({
		[sceneId]: ': 他还在。 #aaaa\n: 他出了门。 #bbbb',
		[next]: ': 门关着。 #cccc\n: 仍然安静。 #dddd',
	})
	const first = {
		sceneId,
		directives: [bg, show, open],
		newAssets: [departing],
		aftermath: [{ ...leave, mode: 'transition' as const, retired: [ada] }],
	}
	const result = await h.submit(first, {
		sceneId: next,
		directives: [hide, close],
	})
	expect(result.isError, JSON.stringify(result.content)).not.toBeTruthy()
	expect(h.resume().remaining.size).toBe(0)
	const project = await h.reopen()
	expect((await h.plan()).aftermath).toMatchObject([
		{ sceneId, landing: { sceneId: next, lineId: 'cccc', images: [hall] } },
	])
	const registry = await drawnRegistry(project)
	const original = await h.source(next)
	const firstSource = await h.source()
	const check = (nvs: string, prior = firstSource) =>
		screenDraft(
			{
				workId,
				chapterId,
				paragraphIds: ['p0001'],
				speakerNames: {},
				customMarks: [],
				registry,
				scenes: [
					{ sceneId, nvs: prior },
					{ sceneId: next, nvs },
				],
			},
			project,
		).findings.filter((f) => f.kind === 'state')
	expect(check(original)).toEqual([])
	const restored = original.replace(': 仍然', `@show ${ada} left\n: 仍然`)
	const [problem] = check(restored)
	expect(problem).toMatchObject({ sceneId: next, from: 'dddd' })
	expect(problem.subject).not.toMatch(/#|ada|cg-door/)
	expect(
		check(
			restored.replace(': 门关着', '@filter brightness value 0.5\n: 门关着'),
		)[0].key,
	).not.toBe(problem.key)
	expect(
		check(original.replace(': 门关着', `@show ${ben} left\n: 门关着`)),
	).toEqual([])
	expect(check(restored, firstSource.replace('出了门', '没走'))).toEqual([])
	expect(check(original.replace('@cg none', ''))).toMatchObject([
		{ sceneId: next, from: 'dddd' },
	])
	const substitute = restored.replace(ada, ben)
	expect(check(substitute)).toEqual([])
	registry.entries[2].path = registry.entries[1].path
	expect(check(substitute)).toMatchObject([{ sceneId: next, from: 'dddd' }])
})

it.each([false, true])('近景停留多句后按当句批准回场：%s', async (returns) => {
	const entry = { sceneId, lineId: 'eeee', change: '她回来', entrants: ['ada'] }
	const h = await fixture(
		{
			[sceneId]: `: 她手里有信。 #aaaa\n: 她放下信和同伴离开。 #bbbb\n: 门响了。 #cccc\n: 又一声。 #dddd\n: ${returns ? '她独自空手回来了' : '屋里只剩客人'}。 #eeee`,
		},
		returns ? [entry] : [],
	)
	const old = { ...departing, id: 'cg-letter', description: '她拿着信' }
	const exit = { ...departing, characters: ['ada', 'ben'] }
	const cut = {
		...departing,
		id: 'cg-lock',
		characters: [],
		description: '门锁',
	}
	const room = { ...departing, id: 'cg-room', description: '房中人' }
	const shot = (asset: string, characters: string[]) =>
		h.submit({
			sceneId,
			directives: [
				bg,
				{ ...open, atLineId: 'aaaa', asset: old.id },
				open,
				{ ...open, atLineId: 'cccc', asset: cut.id },
				{ ...open, atLineId: 'eeee', asset },
			],
			newAssets: [old, exit, cut, { ...room, characters }],
			decisions: returns ? [{ lineId: entry.lineId, mode: 'cg' }] : [],
			aftermath: [
				{ lineId: 'aaaa', mode: 'event', unchanged: true },
				{ ...leave, absent: exit.characters, mode: 'event', retired: [old.id] },
				{ lineId: 'cccc', mode: 'event', unchanged: true },
				{ lineId: 'eeee', mode: 'end' },
			],
		})
	expect((await shot(old.id, [])).content[0]).toMatchObject({
		text: expect.stringMatching(/#eeee.*cg-letter/),
	})
	expect((await shot(room.id, ['ada', 'ben'])).content[0]).toMatchObject({
		text: expect.stringMatching(returns ? /#eeee.*ben/ : /#eeee.*ada/),
	})
	const characters = [returns ? 'ada' : 'eve']
	const ok = await shot(room.id, characters)
	expect(ok.isError, JSON.stringify(ok.content)).not.toBeTruthy()
	if (!returns) return
	const project = await h.reopen()
	const registry = await drawnRegistry(project)
	for (const asset of [old, cut, { ...room, characters }])
		registry.entries.push({
			id: asset.id,
			type: 'cg',
			status: 'drawn',
			aliases: [],
			path: `media/${asset.id}.png`,
			depicts: { characters: asset.characters },
		})
	const check = (nvs: string) =>
		screenDraft(
			{
				workId,
				chapterId,
				paragraphIds: ['p0001'],
				speakerNames: {},
				customMarks: [],
				registry,
				scenes: [{ sceneId, nvs }],
			},
			project,
		).findings.filter((f) => f.kind === 'state')
	const original = await h.source()
	expect(check(original)).toEqual([])
	const changed = original.replace('她独自空手回来了', '屋里仍然没人')
	expect(check(changed)).toMatchObject([{ from: 'eeee' }])
	await project.writeFile(projectFiles.scene(ref, sceneId), changed)
	h.direction.revising = true
	const stale = await h.submit({ sceneId, directives: [] })
	expect(stale.content[0]).toMatchObject({
		text: expect.stringMatching(/#eeee.*ada/),
	})
})

it('后续插画遮住两拍，跨场揭开时仍不能露出已退场的旧立绘；明确再入场除外', async () => {
	const h = await fixture({
		[sceneId]:
			': 他还在。 #aaaa\n: 他出了门。 #bbbb\n: 门闩落下。 #cccc\n: 锁扣轻响。 #dddd',
		[next]: ': 屋里静了。 #eeee',
	})
	const detail = {
		...departing,
		id: 'cg-lock',
		characters: [],
		description: '关紧的锁扣',
	}
	const shot = await h.submit({
		sceneId,
		directives: [
			bg,
			show,
			open,
			{ ...open, asset: detail.id, atLineId: 'cccc' },
		],
		newAssets: [departing, detail],
		aftermath: [
			{ ...leave, mode: 'event' },
			{ lineId: 'cccc', mode: 'return', unchanged: true },
		],
	})
	expect(shot.isError, JSON.stringify(shot.content)).not.toBeTruthy()
	const uncover = { ...close, atLineId: 'eeee' }
	const stale = await h.submit({ sceneId: next, directives: [uncover] })
	expect(stale.content[0]).toMatchObject({
		text: expect.stringMatching(/#eeee.*ada/),
	})
	expect(h.resume().remaining).toEqual(new Set([next]))
	const fixed = await h.submit({
		sceneId: next,
		directives: [{ ...hide, atLineId: 'eeee' }, uncover],
	})
	expect(fixed.isError, JSON.stringify(fixed.content)).not.toBeTruthy()
	const project = await h.reopen()
	const registry = await drawnRegistry(project)
	registry.entries.push({
		id: detail.id,
		type: 'cg',
		status: 'drawn',
		aliases: [],
		path: 'media/lock.png',
		depicts: { characters: [] },
	})
	const prior = await h.source()
	const check = (nvs: string) =>
		screenDraft(
			{
				workId,
				chapterId,
				paragraphIds: ['p0001'],
				speakerNames: {},
				customMarks: [],
				registry,
				scenes: [
					{ sceneId, nvs: prior },
					{ sceneId: next, nvs },
				],
			},
			project,
		).findings.filter((f) => f.kind === 'state')
	const original = await h.source(next)
	expect(check(original)).toEqual([])
	const staleDraft = original.replace('@hide ada', '')
	expect(check(staleDraft)).toMatchObject([{ sceneId: next, from: 'eeee' }])
	expect(
		check(
			staleDraft.replace(': 屋里静了。', `@show ${ada} left\n: 他又推门进来。`),
		),
	).toEqual([])
})

it.each([true, false])(
	'隔场先交的临时舞台不能锁定切回句；补齐后按真实落点回执（中间切回：%s）',
	async (early) => {
		const third = 'fedcba98'
		const h = await fixture({
			[sceneId]: ': 他还在。 #aaaa\n: 他看向窗外。 #bbbb',
			[next]: ': 风吹过。 #cccc',
			[third]: ': 天亮了。 #dddd',
		})
		await h.submit({
			sceneId: third,
			directives: [{ ...close, atLineId: 'dddd' }],
		})
		const event = await h.submit({
			sceneId,
			directives: [bg, show, open],
			newAssets: [departing],
			aftermath: [{ lineId: 'bbbb', mode: 'return', unchanged: true }],
		})
		expect(event.isError, JSON.stringify(event.content)).not.toBeTruthy()
		expect((await h.plan()).aftermath?.[0].landing).toBeUndefined()
		expect(h.resume().remaining).toEqual(new Set([next]))
		const filled = await h.submit({
			sceneId: next,
			directives: early ? [close] : [],
		})
		expect(filled.isError, JSON.stringify(filled.content)).not.toBeTruthy()
		expect(h.resume().remaining.size).toBe(0)
		expect((await h.plan()).aftermath).toMatchObject([
			{
				landing: {
					sceneId: early ? next : third,
					lineId: early ? 'cccc' : 'dddd',
					images: [hall, ada],
				},
			},
		])
	},
)

it('后交前场时复算已交后场：旁白场也要重开错误的切回，不覆盖后场文件', async () => {
	const h = await fixture({
		[sceneId]: ': 他还在。 #aaaa\n: 他出了门。 #bbbb',
		[next]: ': 门关着。 #cccc\n: 仍然安静。 #dddd',
	})
	await h.submit({ sceneId: next, directives: [bg, close] })
	const original = await h.source(next)
	const result = await h.submit({
		sceneId,
		directives: [bg, show, open],
		newAssets: [departing],
		aftermath: [leave],
	})
	expect(result.content[0]).toMatchObject({
		text: expect.stringContaining('#cccc'),
	})
	expect(await h.source(next)).toBe(original)
	expect(h.resume().remaining).toEqual(new Set([next]))
	const fixed = await h.submit({
		sceneId: next,
		replaceScene: true,
		directives: [bg, hide, close],
	})
	expect(fixed.isError, JSON.stringify(fixed.content)).not.toBeTruthy()
	expect(h.resume().remaining.size).toBe(0)
	expect((await h.plan()).aftermath).toMatchObject([
		{ landing: { sceneId: next, images: [hall] } },
	])
})

it('连续事件不经旧画面过渡，不能把原图当作结果；章末事件不得提前撤下', async () => {
	const h = await fixture({
		[sceneId]:
			': 两人相对。 #aaaa\n: 一人倒下。 #bbbb\n: 一人还站着。 #cccc\n: 他停住。 #dddd',
	})
	const before = { ...departing, id: 'cg-before', characters: ['ada', 'ben'] }
	const after = { ...departing, id: 'cg-after', characters: ['ben'] }
	const shot = (id: string, end: boolean) =>
		h.submit({
			sceneId,
			newAssets: [before, departing, after],
			directives: [
				bg,
				{ ...open, asset: before.id, atLineId: 'aaaa' },
				open,
				{ ...open, asset: id, atLineId: 'cccc' },
				...(end ? [] : [{ ...close, atLineId: 'dddd' }]),
			],
			aftermath: [
				{ lineId: 'aaaa', mode: 'event', unchanged: true },
				{ lineId: 'bbbb', mode: 'event', retired: [before.id] },
				{ lineId: 'cccc', mode: 'end' },
			],
		})
	expect((await shot(before.id, true)).content[0]).toMatchObject({
		text: expect.stringContaining('cg-before'),
	})
	expect((await shot(after.id, false)).content[0]).toMatchObject({
		text: expect.stringContaining('章末'),
	})
	const ok = await shot(after.id, true)
	expect(ok.isError, JSON.stringify(ok.content)).not.toBeTruthy()
	expect((await h.plan()).aftermath).toMatchObject([
		{ landing: { images: [departing.id] } },
		{ landing: { images: [after.id] } },
		{ mode: 'end' },
	])
})

it('关键姿势切回不能把已换过的持物还原；无交接的手排旧图仍可保留', async () => {
	const h = await fixture({
		[sceneId]: ': 他站着。 #aaaa\n: 他收起手套。 #bbbb\n: 他站着。 #cccc',
	})
	await h.project.write(
		projectFiles.character({ level: 'work', volumeId, workId }, 'ada'),
		{
			formatVersion,
			entries: [
				{
					id: 'ada',
					name: '阿达',
					aliases: [],
					major: true,
					status: 'confirmed',
					costumes: [{ id: 'coat', description: '外套' }],
				},
			],
		},
	)
	const put = 'ada/coat/put'
	const empty = 'ada/coat/empty'
	const shot = (asset: string) =>
		h.submit({
			sceneId,
			directives: [
				bg,
				show,
				{ op: 'face', atLineId: 'bbbb', asset: put },
				{ op: 'face', atLineId: 'cccc', asset },
			],
			newAssets: [
				{
					id: put,
					kind: 'expression',
					name: '收起',
					pose: true,
					base: ada,
					description: '收起手套',
				},
				{
					id: empty,
					kind: 'expression',
					name: '空手',
					base: ada,
					description: '手中空无一物',
				},
			],
			aftermath: [{ lineId: 'bbbb', mode: 'return', retired: [ada] }],
		})
	expect((await shot(ada)).content[0]).toMatchObject({
		text: expect.stringContaining(ada),
	})
	const ok = await shot(empty)
	expect(ok.isError, JSON.stringify(ok.content)).not.toBeTruthy()
	expect((await h.plan()).aftermath).toMatchObject([
		{ asset: put, landing: { images: [hall, empty] } },
	])
	const manual = await fixture({
		[sceneId]:
			'@bg hall/day\n@show ada/coat/neutral left\n: 仍旧站着。 #aaaa\n@cg cg-door\n: 看向门外。 #bbbb\n@cg none\n: 仍旧站着。 #cccc',
	})
	await manual.project.write(
		projectFiles.assetRegistry({ level: 'work', volumeId, workId }),
		await drawnRegistry(manual.project),
	)
	expect(
		(await manual.submit({ sceneId, directives: [] })).isError,
	).not.toBeTruthy()
})

it('拒收章外与损坏的重开记录；失败本身不能授权改写已交场次', () => {
	const delivery = new DirectDelivery(chapterId, [sceneId, next], true)
	const message = (scene: unknown) => ({
		role: 'toolResult',
		toolName: 'art_direct',
		details: { chapterId, plannedAssetIds: [], scenes: [scene] },
	})
	delivery.restore([
		message({ sceneId }),
		message({
			sceneId: 'outside',
			warning: '其他章节',
			reopen: [{ sceneId, message: '错章' }],
		}),
		message({ sceneId: next, reopen: [null] }),
	])
	expect([...delivery.remaining]).toEqual([next])
	expect(delivery.reopened.size).toBe(0)
	expect(delivery.warnings.size).toBe(0)
	delivery.restore([
		message({ sceneId: next }),
		{ role: 'toolResult', toolName: 'art_direct', isError: true },
	])
	expect(delivery.remaining.size).toBe(0)
	expect(delivery.revising).toBe(false)
})

it.each([1, 2])(
	'重排尝试 %i 场后中断：失败、带警告的交付与未完成场次可按原范围重排',
	async (attempts) => {
		const third = 'fedcba98'
		const h = await fixture({
			[sceneId]: '@bg hall/day\n: 门外亮着灯。 #aaaa',
			[next]: '@bg hall/day\n: 他看向门外。 #bbbb',
			[third]: '@bg hall/day\n: 门开了。 #cccc',
		})
		const { project, sessionId, direction } = h
		const all = [sceneId, next, third].map((sceneId) => ({
			sceneId,
			directives: [],
		}))
		await h.submit(...all)
		const steer = bindQueuedInput(
			{ role: 'user', content: '改一下背景。', timestamp: 1 },
			'steer',
		)
		const lookup = { role: 'toolResult', toolName: 'script_read_chapter' }
		const invalid = {
			role: 'toolResult',
			toolName: 'art_direct',
			isError: true,
		}
		const replay = h.resume()
		direction.steer()
		direction.afterMessage(lookup)
		direction.afterMessage(invalid)
		replay.restore([steer, lookup, invalid])
		expect(replay.revising).toBe(true)
		expect(replay).toEqual(direction)

		const args = {
			chapterId,
			summary: '按插话重排。',
			scenes: [
				{ ...all[0], replaceScene: true, music: 'missing' },
				{
					sceneId: next,
					replaceScene: true,
					directives: [{ ...bg, atLineId: 'dead' }],
				},
				{ ...all[2], replaceScene: true },
			],
		}
		const call = {
			type: 'toolCall',
			id: 'revise',
			name: 'art_direct',
			arguments: args,
		}
		const entry = project.store.appendSessionEntry({
			sessionId,
			actor: 'assistant',
			kind: 'message',
			content: {
				message: { role: 'assistant', content: [call], stopReason: 'toolUse' },
			},
		})
		const executions = new ExecutionStore(project)
		executions.create({
			executionId: 'revision',
			taskId: 'stage',
			workId,
			sessionId,
			tailEntryId: entry.entryId,
			inputRef: { upstreamResultRefs: [] },
		})
		executions.start('revision')
		const abort = new AbortController()
		let checkpoints = 0
		const update = project.store.updateSessionStatus.bind(project.store)
		const stop = vi
			.spyOn(project.store, 'updateSessionStatus')
			.mockImplementation((...args) => {
				const result = update(...args)
				if (args[2]?.progress?.partialTool && ++checkpoints === attempts)
					abort.abort()
				return result
			})
		try {
			await expect(
				h.tool.execute(call.id, args, abort.signal),
			).rejects.toMatchObject({ name: 'AbortError' })
		} finally {
			stop.mockRestore()
		}
		const due = attempts === 1 ? [sceneId, next, third] : [sceneId, third]
		expect([...direction.remaining]).toEqual(due)
		if (attempts === 2)
			expect(direction.warnings.get(next)).toContain('行号不在本场')
		expect(direction.revising).toBe(false)
		await recoverInterruptedSession(project, sessionId)
		const result = project.store
			.listSessionEntries(sessionId)
			.findLast((e) => e.kind === 'tool')?.content.message
		expect(result).toMatchObject({
			isError: attempts === 1,
			details: { unfinished: attempts === 1 ? [next, third] : [third] },
		})
		if (attempts === 1)
			expect(JSON.stringify(result)).not.toContain('中断前已交付')
		await h.reopen()
		expect(h.direction).toEqual(direction)
		const repair = await h.submit(
			...all.map(({ sceneId }) => ({
				sceneId,
				replaceScene: true,
				directives: [bg, { op: 'filter' as const, atLineId: '', value: 0.6 }],
			})),
		)
		expect(repair.details?.scenes.map((s) => s.sceneId)).toEqual(due)
		for (const id of due) {
			expect(await h.source(id)).toContain('@filter brightness value 0.6')
			expect(h.direction.canReplace(id)).toBe(false)
		}
		if (attempts === 2) expect(await h.source(next)).not.toContain('@filter')
		expect(h.direction.remaining.size).toBe(0)
		expect(h.direction.warnings).toEqual(direction.warnings)
		expect(h.resume()).toEqual(h.direction)
	},
)

it('重排失败保留警告与补交任务，成功后清除；插话须待明确答复', async () => {
	const h = await fixture({ [sceneId]: ': 门外。 #aaaa' })
	await h.submit({ sceneId, directives: [{ ...bg, atLineId: 'dead' }] })
	const { direction } = h
	expect(direction.warnings.get(sceneId)).toContain('行号不在本场')
	const steer = bindQueuedInput(
		{ role: 'user', content: '再看看。', timestamp: 1 },
		'again',
	)
	const replay = h.resume()
	replay.reviewed = true
	replay.restore([
		steer,
		{ role: 'toolResult', toolName: 'script_read_chapter' },
	])
	expect(replay.revising).toBe(true)
	expect(replay.reviewed).toBe(false)
	replay.restore([{ role: 'assistant', stopReason: 'stop' }])
	expect(replay.revising).toBe(false)
	replay.reviewed = true
	replay.restore([], true)
	expect(replay.revising).toBe(true)
	expect(replay.reviewed).toBe(false)
	direction.reviewed = true
	direction.revising = true
	const failed = await h.submit({ sceneId, music: 'missing', directives: [] })
	direction.afterMessage({
		role: 'toolResult',
		toolName: 'art_direct',
		...failed,
	})
	expect(direction.remaining).toEqual(new Set([sceneId]))
	expect(direction.warnings.get(sceneId)).toContain('行号不在本场')
	expect(direction.revising).toBe(false)
	expect(h.resume()).toEqual(direction)
	await h.submit({ sceneId, replaceScene: true, directives: [bg, show] })
	expect(await h.source()).toContain('@show ada/coat/neutral')
	expect(direction.warnings.size).toBe(0)
	expect(direction.remaining.size).toBe(0)
	expect(h.resume()).toEqual(direction)
})

it('前场补交改变继承的亮度，只重开失效场；热续交和中断恢复使用同一回执', async () => {
	const third = 'fedcba98'
	const h = await fixture(
		{
			[sceneId]: ': 灯亮着。 #aaaa',
			[next]: ': 天色暗下。 #bbbb',
			[third]: ': 重新亮了。 #cccc',
		},
		[
			{ sceneId: next, lineId: 'bbbb', change: '天暗下来' },
			{ sceneId: third, lineId: 'cccc', change: '灯光恢复' },
		],
	)
	const light = (value: number) => ({
		op: 'filter' as const,
		atLineId: '',
		value,
	})
	const decisions = [{ lineId: 'bbbb', mode: 'light' as const }]
	await h.submit(
		{ sceneId, directives: [{ op: 'hide', atLineId: '' }] },
		{ sceneId: next, directives: [bg, light(0.4)], decisions },
		{
			sceneId: third,
			directives: [light(1)],
			decisions: [{ lineId: 'cccc', mode: 'light' }],
		},
	)
	expect(h.direction.remaining).toEqual(new Set([sceneId]))
	expect(h.resume()).toEqual(h.direction)
	const oldB = await h.source(next)
	const oldC = await h.source(third)
	const retry = await h.submit({ sceneId, directives: [bg, light(0.4)] })
	expect(retry.content[0]).toMatchObject({
		text: expect.stringContaining('#bbbb'),
	})
	expect(h.resume()).toEqual(h.direction)
	for (const delivery of [h.direction, h.resume()]) {
		expect(delivery.remaining).toEqual(new Set([next]))
		expect(delivery.reminder).toContain('#bbbb')
		expect(() => delivery.verify()).toThrow(next)
	}
	expect((await h.plan()).decisions.map((d) => d.sceneId)).toEqual([third])
	expect(await h.source(next)).toBe(oldB)
	const repair = await h.submit({
		sceneId: next,
		replaceScene: true,
		directives: [bg, light(0.8)],
		decisions,
	})
	expect(repair.isError, JSON.stringify(repair.content)).not.toBeTruthy()
	expect(await h.source(next)).toContain('@filter brightness value 0.8')
	expect(await h.source(next)).not.toContain('0.4')
	expect(await h.source(third)).toBe(oldC)
	expect(h.resume().remaining.size).toBe(0)
	expect(h.resume()).toEqual(h.direction)
	expect((await h.plan()).decisions.map((d) => d.sceneId)).toEqual([
		next,
		third,
	])
})

it('替换空调度能够消除旧亮度和恢复指令，不删手写运镜及模糊', async () => {
	const h = await fixture({
		[sceneId]:
			'@camera sway\n@filter brightness value 0.4\n: 变暗了。 #aaaa\n@filter none\n: 门开了。 #bbbb\n@filter blur value 0.5\n: 看不见。 #cccc\n@filter none\n: 恢复清晰。 #dddd',
	})
	h.direction.revising = true
	const result = await h.submit({ sceneId, replaceScene: true, directives: [] })
	expect(result.isError).not.toBeTruthy()
	const source = await h.source()
	expect(source).not.toContain('@filter brightness')
	expect(source).not.toContain('@filter none\n: 门开了。')
	expect(source).toContain('@filter blur value 0.5')
	expect(source).toContain('@filter none\n: 恢复清晰。')
	expect(source).toContain('@camera sway')
})

it('补交清退已交场次依赖的说话人时只重开那场，不改后场文件', async () => {
	const h = await fixture({
		[sceneId]: '@bg hall/day\n@show ada/coat/neutral left\n: 暮色。 #aaaa',
		[next]: 'ada: 你还在吗？ #bbbb',
	})
	await h.submit({ sceneId: next, directives: [] })
	const old = await h.source(next)
	await h.submit({
		sceneId,
		directives: [{ op: 'hide', target: 'ada', atLineId: 'aaaa' }],
	})
	expect(h.resume().remaining).toEqual(new Set([next]))
	expect(h.direction.reminder).toContain('#bbbb')
	expect(await h.source(next)).toBe(old)
})

it('整章提交只退回缺项场，不重复写入已完成的一拍插画或为画中对手预画整套立绘', async () => {
	const h = await fixture(
		{
			[sceneId]:
				': 两人僵持。 #aaaa\n: 她伸手却抓了个空。 #bbbb\n: 他抽回手。 #cccc',
			[next]: ': 外面很暗。 #bbbb',
		},
		[
			{ sceneId, lineId: 'bbbb', change: '伸手落空' },
			{ sceneId: next, lineId: 'bbbb', change: '院外天黑' },
		],
	)
	const prompt = await h.prompt()
	expect(prompt).toContain(`场景 ${sceneId} #bbbb："伸手落空"`)
	expect(prompt).toContain(`场景 ${next} #bbbb："院外天黑"`)
	const result = await h.submit(
		{
			sceneId,
			directives: [
				bg,
				{ op: 'cg', asset: 'cg-miss', atLineId: 'bbbb' },
				{ op: 'cg', asset: 'none', atLineId: 'cccc' },
			],
			newAssets: [
				guest,
				{
					kind: 'cg',
					id: 'cg-miss',
					name: '落空',
					description: '双方手指错开',
					characters: ['ada', 'eve'],
				},
			],
			decisions: [{ lineId: 'bbbb', mode: 'cg' }],
			aftermath: [{ lineId: 'bbbb', mode: 'return', unchanged: true }],
		},
		{
			sceneId: next,
			directives: [{ op: 'show', atLineId: '', asset: eve }],
			newAssets: [guest],
		},
	)
	expect(result.details?.plannedAssetIds).toEqual(['cg-miss'])
	expect(result.content[0]).toMatchObject({
		text: expect.stringContaining(`#bbbb`),
	})
	expect(h.project.store.getAsset(workId, eve)).toBeFalsy()
	expect(h.direction.remaining).toEqual(new Set([next]))
	const first = await h.source()
	expect(first).toContain('@cg cg-miss\n: 她伸手却抓了个空。 #bbbb\n@cg none')
	const retry = await h.submit(
		{ sceneId, directives: [], replaceScene: true },
		{
			sceneId: next,
			directives: [{ op: 'filter', atLineId: 'bbbb', value: 0.4 }],
			decisions: [{ mode: 'light', lineId: 'bbbb' }],
		},
	)
	expect(retry.isError, JSON.stringify(retry.content)).not.toBeTruthy()
	expect(await h.source()).toBe(first)
	expect(await h.source(next)).toContain('@filter brightness value 0.4')
	expect((await h.plan()).decisions).toEqual([
		{ sceneId, lineId: 'bbbb', mode: 'cg' },
		{ sceneId: next, lineId: 'bbbb', mode: 'light' },
	])
	expect(h.direction.remaining.size).toBe(0)
})

it('一拍的对手在首次实际需要的场次领图，复用已有造型且不为未上台的换装下单', async () => {
	const h = await fixture({
		[sceneId]: 'ada: 你来了。 #aaaa',
		[next]: 'eve: 交出来。 #aaaa\nada: 不。 #bbbb',
	})
	const result = await h.submit(
		{
			sceneId,
			directives: [bg, show],
			newAssets: [
				guest,
				{ ...guest, id: 'eve/gala/neutral', description: '礼服' },
			],
		},
		{
			sceneId: next,
			directives: [
				{ op: 'show', asset: eve, slot: 'right', atLineId: 'aaaa' },
				{ op: 'hide', target: 'eve', atLineId: 'bbbb' },
			],
		},
	)
	expect(result.isError, JSON.stringify(result.content)).not.toBeTruthy()
	expect(result.details?.plannedAssetIds).toEqual([eve])
	expect(h.project.store.getAsset(workId, eve)?.metadata.sceneId).toBe(next)
	expect(h.project.store.getAsset(workId, 'eve/gala/neutral')).toBeFalsy()
	expect(await h.source(next)).toContain(
		'@show eve/coat/neutral right\neve: 交出来。 #aaaa\n@hide eve',
	)
})

it('遮住的立绘和错误的群像不能替代新来者，旁白入场和下一句开口分别核对', async () => {
	const h = await fixture(
		{ [sceneId]: ': 门外走来两人。 #aaaa\neve as 黑影: 等一下。 #bbbb' },
		[
			{
				sceneId,
				lineId: 'aaaa',
				change: '两位陌生人走来',
				entrants: ['eve', 'ben'],
			},
		],
	)
	const shot = (characters: string[], source?: string) =>
		h.submit({
			sceneId,
			directives: [
				bg,
				{ ...show, asset: eve },
				{ op: 'cg', asset: 'cg-night', atLineId: 'aaaa' },
			],
			voiceSources: source ? [{ lineId: 'bbbb', source }] : undefined,
			newAssets: [
				guest,
				{
					kind: 'cg',
					id: 'cg-night',
					name: '夜色',
					description: '夜色中的人影',
					characters,
				},
			],
			decisions: [{ lineId: 'aaaa', mode: 'cg' }],
			aftermath: [{ lineId: 'aaaa', mode: 'end' }],
		})
	const failed = await shot(['ada'])
	expect(failed.isError).toBe(true)
	expect(failed.content[0]).toMatchObject({
		text: expect.stringMatching(/#aaaa.*#bbbb/),
	})
	expect(await h.source()).not.toContain('@show')
	expect((await shot(['eve'])).isError).toBe(true)
	expect((await shot(['eve', 'ben', 'ada'])).isError).toBe(true)
	expect((await shot(['eve', 'ben', 'ada'], '门外')).isError).not.toBeTruthy()
})

it('画外音必须绑定原句本人且画面消歧，压暗旧人不额外画图', async () => {
	const h = await fixture({
		[sceneId]:
			'@bg hall/day\n@show ada/coat/neutral left\neve as 门外的人: 开门。 #aaaa',
	})
	const offscreen = [{ lineId: 'aaaa', characterId: 'eve' }]
	expect((await h.submit({ sceneId, directives: [] })).isError).toBe(true)
	const directives = [
		{
			op: 'shadow' as const,
			mode: 'on' as const,
			target: 'ada',
			atLineId: 'aaaa',
		},
	]
	expect(
		(
			await h.submit({
				sceneId,
				directives,
				offscreen: [{ lineId: 'aaaa', characterId: 'ben' }],
			})
		).isError,
	).toBe(true)
	const result = await h.submit({ sceneId, directives, offscreen })
	expect(result.isError, JSON.stringify(result.content)).not.toBeTruthy()
	expect(result.details?.plannedAssetIds).toEqual([])
	expect((await h.plan()).offscreen).toEqual([{ ...offscreen[0], sceneId }])
	expect(await h.source()).toContain(
		'@show ada/coat/neutral left\n@shadow ada on',
	)
})

it('明确画外时可以留在听者插画上，消歧建议不触发重交', async () => {
	const h = await fixture({ [sceneId]: 'eve as 门外的人: 开门。 #aaaa' })
	const result = await h.submit({
		sceneId,
		directives: [{ op: 'cg', asset: 'cg-listener', atLineId: '' }],
		aftermath: [{ lineId: 'aaaa', mode: 'end' }],
		newAssets: [
			{
				kind: 'cg',
				id: 'cg-listener',
				name: '惊觉',
				description: '门内的人转头',
				characters: ['ada'],
			},
		],
		offscreen: [{ lineId: 'aaaa', characterId: 'eve' }],
	})
	expect(result.isError).not.toBeTruthy()
	expect(result.content[0]).toMatchObject({
		text: expect.stringMatching(/#aaaa.*eve.*ada.*听者/),
	})
	expect(result.details?.scenes[0].warning).toBeUndefined()
	expect(h.direction.remaining.size).toBe(0)
})

it('切回旧人时不强拆一拍', async () => {
	const h = await fixture({
		[sceneId]: 'ada: 你来了。 #aaaa\nben: 谁？ #bbbb\nada: 是我。 #cccc',
	})
	const result = await h.submit({
		sceneId,
		directives: [
			bg,
			show,
			{ ...show, asset: ben, slot: 'right' },
			{ ...show, asset: eve, atLineId: 'bbbb' },
			{ ...show, atLineId: 'cccc' },
		],
		newAssets: [guest],
	})
	expect(result.isError, JSON.stringify(result.content)).not.toBeTruthy()
	expect(result.content[0]).toMatchObject({
		text: expect.stringContaining('#cccc 换到 ada'),
	})
})

it('旁白写新人到场和听者反应时可同框，不能让无关的人替听者留下', async () => {
	const h = await fixture(
		{
			[sceneId]:
				'ben as ada: 有人来了。 #aa01\nada as 客人: 谁？ #aaaa\n: 来客进门，阿达松了口气。 #bbbb',
		},
		[{ sceneId, lineId: 'bbbb', change: '来客进门', entrants: ['eve'] }],
		[{ sceneId, lineId: 'bbbb', subjects: ['eve', 'ada'] }],
	)
	const enter = (slot: 'left' | 'right') =>
		h.submit({
			sceneId,
			directives: [
				bg,
				show,
				{ ...show, asset: ben, slot: 'right' },
				{ ...show, asset: eve, atLineId: 'bbbb', slot },
			],
			decisions: [{ lineId: 'bbbb', mode: 'enter', target: 'eve' }],
			newAssets: [guest],
		})
	expect((await enter('left')).content[0]).toMatchObject({
		text: expect.stringContaining('独占'),
	})
	const result = await enter('right')
	expect(result.details?.plannedAssetIds).toEqual([eve])
	expect(await h.source()).toContain('@show eve/coat/neutral right')
})

it('换人让新来者用原句独占一拍，再恢复对手，不添加停顿', async () => {
	const h = await fixture({
		[sceneId]: 'ada: 谁？ #aaaa\neve: 是我。 #bbbb\nben: 进来。 #cccc',
	})
	const pair = [bg, show, { ...show, asset: ben, slot: 'right' as const }]
	const arrived = { ...show, asset: eve, atLineId: 'bbbb' }
	const wrong = await h.submit({
		sceneId,
		directives: [...pair, arrived],
		newAssets: [guest],
	})
	expect(wrong.isError).toBe(true)
	expect(wrong.content[0]).toMatchObject({
		text: expect.stringContaining('独占'),
	})
	const result = await h.submit({
		sceneId,
		directives: [
			...pair,
			{ op: 'hide', target: 'ben', atLineId: 'bbbb' },
			arrived,
			{ ...show, asset: ben, slot: 'right', atLineId: 'cccc' },
		],
		newAssets: [guest],
	})
	expect(result.isError, JSON.stringify(result.content)).not.toBeTruthy()
	expect(result.details?.plannedAssetIds).toEqual([eve])
	expect(await h.source()).not.toContain('@wait')
})

it('没有真实变化时不接受空泛的演出指令或空理由，保留手动镜头和有意留白', async () => {
	const h = await fixture(
		{
			[sceneId]:
				'@bg hall/day\n@camera sway\n: 风停了。 #aaaa\n: 水面归于平静。 #bbbb',
		},
		[{ sceneId, lineId: 'bbbb', change: '水面静止' }],
	)
	const before = await h.source()
	expect(
		(
			await h.submit({
				sceneId,
				replaceScene: true,
				directives: [],
				decisions: [{ lineId: 'bbbb', mode: 'text', reason: '水面不在画内。' }],
			})
		).isError,
	).toBe(true)
	for (const decision of [
		{ mode: 'background' as const },
		{ mode: 'text' as const, reason: '   ' },
	]) {
		const result = await h.submit({
			sceneId,
			directives: [{ ...bg, atLineId: 'bbbb' }],
			decisions: [{ lineId: 'bbbb', ...decision }],
		})
		expect(result.isError).toBe(true)
	}
	const result = await h.submit({
		sceneId,
		directives: [],
		decisions: [
			{ lineId: 'bbbb', mode: 'text', reason: '镜头朝着门，水面不在画内。' },
		],
	})
	expect(result.isError).not.toBeTruthy()
	expect(await h.source()).toBe(before)
	expect((await h.plan()).decisions[0].reason).toContain('水面不在画内')
})

it('只介绍未到场的人时不让旁人代替，不因缺少素材而要求出图；成片检查使用当前草稿', async () => {
	const narration = ['aaaa', 'bbbb'].map((lineId) => ({
		sceneId,
		lineId,
		subjects: ['eve'],
		unseen: ['eve'],
	}))
	const h = await fixture(
		{ [sceneId]: ': 店主有个徒弟。 #aaaa\n: 她年纪虽轻，手艺却好。 #bbbb' },
		[],
		narration,
	)
	expect(await h.prompt()).toContain(JSON.stringify(narration))
	const original = await h.source()
	const wrong = await h.submit({
		sceneId,
		directives: [bg, show, { ...show, asset: ben, slot: 'right' }],
	})
	expect(wrong.isError).toBe(true)
	expect(wrong.content[0]).toMatchObject({
		text: expect.stringContaining('#bbbb'),
	})
	expect(await h.source()).toBe(original)
	const early = await h.submit({
		sceneId,
		directives: [bg, { ...show, asset: eve }],
		newAssets: [guest],
	})
	expect(early.content[0]).toMatchObject({
		text: expect.stringContaining('尚不能入画'),
	})
	expect(h.project.store.getAsset(workId, eve)).toBeFalsy()
	expect(
		(await h.submit({ sceneId, directives: [bg] })).isError,
	).not.toBeTruthy()
	const registry = await h.project.read(
		projectFiles.assetRegistry({ level: 'work', volumeId, workId }),
	)
	const check = (nvs: string) =>
		screenDraft(
			{
				workId,
				chapterId,
				paragraphIds: ['p0001'],
				customMarks: [],
				speakerNames: { ada: '客人', eve: '客人' },
				registry,
				scenes: [{ sceneId, nvs }],
			},
			h.project,
		).findings.filter((f) => f.kind === 'misattributed')
	const neutral = await h.source()
	expect(check(neutral)).toEqual([])
	const draft = neutral.replace(': 店主', `@show ${ada} center\n: 店主`)
	expect(check(draft)).toMatchObject([
		{ from: 'aaaa', narration: 'other', subject: '' },
		{ from: 'bbbb', narration: 'other', subject: '' },
	])
	expect(check(draft.replace('手艺却好', '才刚入门'))).toMatchObject([
		{ from: 'aaaa' },
	])
})

it('前场补交改变后场继承的画面时，纯旁白场也要重新核对', async () => {
	const h = await fixture(
		{ [sceneId]: ': 门口。 #aaaa', [next]: ': 那位旅人一向独来独往。 #aaaa' },
		[],
		[{ sceneId: next, lineId: 'aaaa', subjects: ['ben'] }],
	)
	await h.submit(
		{ sceneId, directives: [{ op: 'hide', atLineId: '' }] },
		{ sceneId: next, directives: [bg] },
	)
	expect(h.direction.remaining).toEqual(new Set([sceneId]))
	await h.submit({ sceneId, directives: [bg, show] })
	expect(h.resume().remaining).toEqual(new Set([next]))
	const repair = await h.submit({
		sceneId: next,
		directives: [{ ...show, asset: ben, slot: 'right' }],
	})
	expect(repair.isError, JSON.stringify(repair.content)).not.toBeTruthy()
	expect(h.resume().remaining.size).toBe(0)
})
