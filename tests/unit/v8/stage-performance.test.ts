import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { formatVersion, projectFiles } from '@novelive/format/model'
import { direct, emptyStage, toPlaybackBeats } from '@novelive/format/playback'
import { compileEditorScript } from '@novelive/format/script'
import { afterEach, expect, it } from 'vitest'
import { createArtDirectTool } from '../../../packages/creator/src/crew/tools/art/direct'
import { DirectDelivery } from '../../../packages/creator/src/crew/workflow/plan/dispatch'
import {
	assetBrief,
	directBrief,
} from '../../../packages/creator/src/crew/workflow/steps/brief'
import { musicCatalogueFile } from '../../../packages/creator/src/domain/music'
import {
	readChapterScripts,
	readSceneScript,
} from '../../../packages/creator/src/domain/script'
import { makeProject } from '../../fixtures/crew-decisions'
import {
	chapterId,
	ref,
	scene,
	sceneId,
	volumeId,
	workId,
} from '../../fixtures/v8-k6'

const neutral = 'ada/dress/neutral'
const focus = {
	op: 'focus',
	atLineId: 'b002',
	untilLineId: 'b003',
	target: 'ada',
} as const
const impact = { op: 'impact', atLineId: 'b004' } as const
const pause = { op: 'pause', atLineId: 'b005', pace: 'fast' } as const
const delivery = [focus, impact, pause]
const directives = [
	{ op: 'bg', atLineId: '', asset: 'hall/day' },
	{ op: 'show', atLineId: '', asset: neutral, slot: 'left' },
] as const
const lines =
	': 还早。 #b001\n: 她没点头。 #b002\n: 我改了口。 #b003\n: 杯子落了地。 #b004\n: 对不起。 #b005'
const cleanup: (() => Promise<void>)[] = []
afterEach(async () => {
	for (const close of cleanup.splice(0)) await close()
})
async function fixture(body: string, previous?: string, automatic = false) {
	const root = await mkdtemp(join(tmpdir(), 'nl-art-direct-'))
	const project = await makeProject(join(root, 'work'), workId, 1)
	cleanup.push(async () => {
		project.close()
		await rm(root, { recursive: true, force: true })
	})
	const chapter = await project.read(projectFiles.chapter(ref))
	const prior = '11111111'
	await project.write(projectFiles.chapter(ref), {
		...chapter,
		sceneIds: previous ? [prior, sceneId] : [sceneId],
	})
	if (previous)
		await project.writeFile(
			projectFiles.scene(ref, prior),
			`scene 前场\nsource p0001-p0001\n${previous}\n`,
		)
	await scene(project, body)
	const entries = [
		neutral,
		'hall/day',
		'road/day',
		'cg-hall',
		'ada/dress/smile',
	].map((id, i) => ({
		id,
		status: 'drawn' as const,
		aliases: [],
		path: `media/${i}.png`,
		type: (['character', 'location', 'location', 'cg', 'expression'] as const)[
			i
		],
	}))
	await project.write(
		projectFiles.assetRegistry({ level: 'work', volumeId, workId }),
		{ formatVersion, entries },
	)
	for (const entry of entries.slice(0, -1))
		await project.writeFile(entry.path, Buffer.from(entry.id))
	const direction = new DirectDelivery(chapterId, [sceneId], automatic)
	direction.revising = true
	const tool = createArtDirectTool({
		project,
		volumeId,
		workId,
		role: 'director',
		sessionId: 'stage-test',
		customMarks: ['glow'],
		direction,
	})
	type Input = Parameters<typeof tool.execute>[1]['scenes'][number]
	const submit = (
		performances?: Input['performances'],
		options: Partial<Input> = {},
	) =>
		tool.execute('direct', {
			chapterId,
			summary: '看她的反应。',
			scenes: [{ sceneId, directives: [], performances, ...options }],
		})
	const source = async () =>
		(await readSceneScript(project, ref, sceneId)).source
	const revision = () => project.store.getChapter(workId, chapterId)?.revision
	async function play() {
		const draft = await readChapterScripts(project, ref)
		const compiled = compileEditorScript(
			draft.scenes.map((s) => ({ sceneId: s.sceneId, nvs: s.source })),
			{
				assets: entries,
				paragraphIds: chapter.paragraphIds,
				speakers: [],
			},
		)
		let stage = emptyStage()
		return toPlaybackBeats(chapterId, compiled, {}).map((beat) => {
			for (const action of beat.actions) stage = direct(stage, action)
			return { ...beat, stage }
		})
	}
	return { project, submit, source, revision, play }
}

it('交接只认切换前后真正入画的人和图，切出插画不恢复旧状态', async () => {
	const { project, submit, source } = await fixture(lines)
	const close = 'cg-close'
	const reaction = 'ada/dress/relieved'
	const actor = { characterId: 'ada', keep: '左肩一枚铜扣' }
	const plan = (characters: string[]) =>
		submit(undefined, {
			directives: [
				...directives,
				{ op: 'cg', asset: close, atLineId: 'b002' },
				{ op: 'face', asset: 'ada/dress/smile', atLineId: 'b002' },
				{ op: 'cg', asset: 'none', atLineId: 'b004' },
				{ op: 'face', asset: reaction, atLineId: 'b004' },
			],
			newAssets: [
				{
					id: close,
					kind: 'cg',
					characters,
					name: '近景',
					description: '侧身',
					continuity: { atLineId: 'b002', actors: [actor] },
				},
				{
					id: reaction,
					kind: 'expression',
					name: '释然',
					description: '抬眼',
					continuity: {
						atLineId: 'b004',
						actors: [{ characterId: 'ada', change: '从微笑转为惊愕' }],
					},
				},
			],
		})
	const before = await source()
	expect((await plan(['other'])).isError).toBe(true)
	expect(await source()).toEqual(before)
	expect(project.store.getAsset(workId, close)).toBeFalsy()
	const result = await plan(['ada'])
	expect(
		result.details?.plannedAssetIds,
		JSON.stringify(result.content),
	).toEqual([close, reaction])
	const brief = (assetId: string, chapter = chapterId) => {
		const asset = project.store.getAsset(workId, assetId)
		if (!asset) throw new Error(`未登记 ${assetId}`)
		return assetBrief(project, ref, {
			assetId,
			chapterId: chapter,
			kind: asset.kind,
			metadata: asset.metadata,
		})
	}
	expect(await brief(close)).toContain(`从 ${neutral} 切入`)
	const returned = await brief(reaction)
	expect(returned).toContain(`从 ${close} 切入`)
	expect(returned).toContain('从微笑转为惊愕')
	expect(returned).not.toContain('左肩一枚铜扣')
	expect(await brief(reaction, 'ch-2')).not.toContain('从微笑转为惊愕')
})

it('插画暂时切开视线，切回的持物交接只沿用确实露过面且一直在场的本人', async () => {
	const pose = 'ada/dress/lift'
	const keep = '左手仍拿着信，右手举起灯。'
	const submitCut = async (before: string, during: string) => {
		const { submit, project } = await fixture(
			`@bg hall/day\n${before}\n: 她捏着信。 #b001\n@cg cg-hall\n: 外面闪过车灯。 #b002\n${during}\n: 一阵响声。 #b003\n@cg none\n: 她举起灯。 #b004`,
		)
		await project.write(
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
						costumes: [{ id: 'dress', description: '长裙' }],
					},
				],
			},
		)
		const result = await submit(undefined, {
			directives: [{ op: 'face', asset: pose, atLineId: 'b004' }],
			newAssets: [
				{
					id: pose,
					kind: 'expression',
					pose: true,
					base: neutral,
					name: '举灯',
					description: '右手举灯',
					continuity: {
						atLineId: 'b004',
						actors: [{ characterId: 'ada', keep }],
					},
				},
			],
		})
		return { result, project }
	}
	const show = `@show ${neutral} left`
	for (const [before, during] of [
		['', show],
		[show, `@hide ada\n${show}`],
		[show, '@face ada/dress/smile'],
		[show, '@bg road/day'],
		[show, '@fg cg-hall'],
	]) {
		const { result } = await submitCut(before, during)
		expect(JSON.stringify(result.content), during).toContain('交接现场状态')
	}
	const { project, result } = await submitCut(show, '')
	expect(result.isError, JSON.stringify(result.content)).not.toBeTruthy()
	expect(
		project.store.getAsset(workId, pose)?.metadata.continuity,
	).toMatchObject({ actors: [{ characterId: 'ada', from: neutral, keep }] })
})

it.each(['@fg cg-hall', '@zoom 2 right', '@shadow ada on'])(
	'rejects a planned handoff from a concealed portrait: %s',
	async (cue) => {
		const { submit, source, project } = await fixture(
			lines,
			`@bg hall/day\n@show ${neutral} left\n${cue}\n: 等着。 #a001`,
		)
		const original = await source()
		const id = 'cg-close'
		const result = await submit(undefined, {
			directives: [{ op: 'cg', asset: id, atLineId: 'b001' }],
			newAssets: [
				{
					id,
					kind: 'cg',
					characters: ['ada'],
					name: '近景',
					description: '侧身',
					continuity: {
						atLineId: 'b001',
						actors: [{ characterId: 'ada', keep: '铜扣' }],
					},
				},
			],
		})
		expect(result.isError).toBe(true)
		expect(JSON.stringify(result.content)).toContain('交接现场状态')
		expect(await source()).toEqual(original)
		expect(project.store.getAsset(workId, id)).toBeFalsy()
	},
)

it('重排待绘图时重新核对前图和切入句，撤掉切换后不保留旧委托', async () => {
	const { project, submit, source } = await fixture(lines)
	const id = 'cg-hand'
	const entry = {
		id,
		kind: 'cg' as const,
		characters: ['ada'],
		name: '近景',
		description: '手部',
	}
	const plan = (atLineId: string, from: string, anchor?: string) =>
		submit(undefined, {
			replaceScene: true,
			directives: [
				directives[0],
				{ ...directives[1], asset: from },
				{ op: 'cg', asset: id, atLineId },
			],
			newAssets: anchor
				? [
						{
							...entry,
							continuity: {
								atLineId: anchor,
								actors: [{ characterId: 'ada', keep: '左手捏着纸片' }],
							},
						},
					]
				: [],
		})
	const read = () => {
		const asset = project.store.getAsset(workId, id)
		if (!asset) throw new Error('近景未登记')
		return asset
	}
	const smile = 'ada/dress/smile'
	expect(
		(await plan('b002', neutral, 'b002')).details?.plannedAssetIds,
	).toEqual([id])
	const before = await source()
	expect((await plan('b003', smile, 'b002')).isError).toBe(true)
	expect(await source()).toBe(before)
	expect(read().metadata.continuity).toMatchObject({
		atLineId: 'b002',
		actors: [{ from: neutral }],
	})
	expect((await plan('b003', smile, 'b003')).details?.plannedAssetIds).toEqual(
		[],
	)
	expect(read().metadata.continuity).toMatchObject({
		atLineId: 'b003',
		actors: [{ from: smile }],
	})
	const revision = read().revision
	await plan('b003', smile, 'b003')
	expect(read().revision).toBe(revision)
	await plan('b003', neutral)
	expect(read().metadata.continuity).toBeUndefined()
	await plan('b003', neutral, 'b003')
	await plan('b004', neutral)
	expect(read().metadata.continuity).toBeUndefined()
	await plan('b004', neutral, 'b004')
	await submit(undefined, { newAssets: [entry] })
	expect(read().metadata.continuity).toBeUndefined()
})

it.each(['drawn', 'elsewhere'])(
	'不改动定稿或别场的委托：%s',
	async (ownership) => {
		const { project, submit } = await fixture(lines)
		const id = 'cg-glance'
		const entry = {
			id,
			kind: 'cg' as const,
			characters: ['ada'],
			name: '回头',
			description: '回头',
		}
		await submit(undefined, {
			directives: [...directives, { op: 'cg', asset: id, atLineId: 'b002' }],
			newAssets: [entry],
		})
		const asset = project.store.getAsset(workId, id)
		if (!asset) throw new Error('插画未登记')
		const original = project.store.upsertAsset(
			ownership === 'drawn'
				? { ...asset, status: 'drawn' }
				: { ...asset, metadata: { ...asset.metadata, sceneId: '11111111' } },
		)
		const result = await submit(undefined, {
			newAssets: [
				{
					...entry,
					continuity: {
						atLineId: 'b002',
						actors: [{ characterId: 'ada', keep: '左手捏着纸片' }],
					},
				},
			],
		})
		expect(result.details?.plannedAssetIds).toEqual([])
		expect(project.store.getAsset(workId, id)).toEqual(original)
	},
)

it('只改本场指定的声音，不重排画面、不登记图片，重交不增加版本', async () => {
	const visual = `@bg hall/day\n@show ${neutral} left\n@wait 1 #cafe\n${lines}`
	const { project, submit, source, revision } = await fixture(visual)
	const file = musicCatalogueFile(volumeId, workId)
	const track = {
		id: `music_${'a'.repeat(24)}`,
		title: '私人文件名',
		mood: '迟疑、克制',
		contentId: 'a'.repeat(64),
		extension: 'wav' as const,
		bytes: 16044,
	}
	await project.write(file, { music: [track] })
	const brief = await directBrief(project, ref)
	expect(brief).toContain(track.id)
	expect(brief).toContain(track.mood)
	expect(brief).not.toContain(track.title)
	expect(brief).not.toContain(track.contentId)
	const cues = { sound: 'rain', music: track.id } as const
	const result = await submit(undefined, cues)
	expect(result.details).toMatchObject({
		sceneUpdated: true,
		directivesApplied: 0,
		plannedAssetIds: [],
	})
	const first = await source()
	expect(first).toContain(`@sound rain\n@music ${track.id}\n${visual}`)
	const version = revision()
	expect((await submit(undefined, cues)).details?.sceneUpdated).toBe(false)
	expect(revision()).toBe(version)
	expect(await source()).toBe(first)
	await submit(undefined, { sound: 'none' })
	expect(await source()).toBe(first.replace('@sound rain', '@sound none'))
	await submit(undefined, {
		replaceScene: true,
		directives: [{ ...directives[0], asset: 'road/day' }],
	})
	const restaged = await source()
	expect(restaged).toContain('@bg road/day')
	expect(restaged).not.toContain('@show')
	expect(restaged).toContain(`@sound none\n@music ${track.id}`)
	await project.write(file, { music: [] })
	expect((await submit(undefined, cues)).isError).toBe(true)
	expect(await source()).toBe(restaged)
	await submit(undefined, { music: 'none' })
	expect(await source()).toContain('@music none')
	expect(await source()).not.toContain(track.id)
	expect(project.store.listAssets(workId)).toEqual([])
})

it('修改声音和画面时保留自定义标签、手动运镜和停顿', async () => {
	const body =
		'@zoom 1.35 target left\n@wait 1 #cafe\n: {glow}灯{/glow}亮了。 #abcd'
	const { submit, source } = await fixture(body)
	const before = await source()
	await submit(undefined, { sound: 'rain' })
	expect(await source()).toBe(before.replace('@zoom', '@sound rain\n@zoom'))
	await submit(undefined, { sound: 'wind', directives: [...directives] })
	const updated = await source()
	expect(updated).toContain('@sound wind')
	expect(updated).toContain('@bg hall/day')
	expect(updated).toContain(': {glow}灯{/glow}亮了。 #abcd')
	expect(updated).toContain('@zoom 1.35 target left')
	expect(updated).toContain('@wait 1 #cafe')
})

it('未能识别的标签不随调度写入而丢失', async () => {
	const { submit, source } = await fixture(
		': {unknown}灯{/unknown}亮了。 #abcd',
	)
	const before = await source()
	expect((await submit(undefined, { sound: 'wind' })).isError).toBe(true)
	expect(await source()).toBe(before)
})

it('无曲库时不选曲；无效声音拒绝整场，不提前写入画面或登记素材', async () => {
	const { project, submit, source, revision } = await fixture(lines)
	expect(await directBrief(project, ref)).toContain('本作没有导入配乐')
	const before = await source()
	const version = revision()
	for (const cues of [
		{ music: 'https://example.invalid/song.ogg' },
		{ music: 'not_imported' },
		{ sound: 'thunder' as never },
	]) {
		const result = await submit(undefined, {
			...cues,
			directives: [...directives],
			newAssets: [
				{
					id: 'yard/night',
					kind: 'location',
					name: '小院',
					description: '夜色中的小院',
				},
			],
		})
		expect(result.isError).toBe(true)
	}
	expect(await source()).toBe(before)
	expect(revision()).toBe(version)
	expect(project.store.listAssets(workId)).toEqual([])
})

it('开场声音夹在画面指令间时也能识别原调度，重交不重复登场', async () => {
	const { submit, source, revision } = await fixture(
		`@bg hall/day\n@sound wind\n@show ${neutral} left\n${lines}`,
	)
	const before = await source()
	const version = revision()
	const result = await submit(undefined, {
		sound: 'wind',
		directives: [...directives],
	})
	expect(result.details?.sceneUpdated).toBe(false)
	expect(await source()).toBe(before)
	expect(revision()).toBe(version)
})

it('同一群人两次出场只登记一张立绘，不带入同名画外人或被看者的造型', async () => {
	const { project, submit, source } = await fixture(
		'guests as 客人: 真是她！ #b001\nvoice as 客人: 外面还有人。 #b002\nguests as 客人: 她回来了！ #b003',
	)
	await project.write(
		projectFiles.character({ level: 'work', volumeId, workId }, 'ada'),
		{
			formatVersion,
			entries: [{ id: 'ada', name: '阿达', aliases: [], status: 'confirmed' }],
		},
	)
	const asset = 'guests/plain/neutral'
	const result = await submit(undefined, {
		directives: [
			{ op: 'show', atLineId: 'b001', asset, slot: 'left' },
			{ op: 'hide', atLineId: 'b002', target: 'guests' },
			{ op: 'show', atLineId: 'b003', asset, slot: 'left' },
		],
		newAssets: [
			{
				kind: 'character',
				id: asset,
				name: '客人',
				description: '两名短衣客人一高一矮，向右看着阿达笑。',
			},
		],
	})
	expect(result.details?.plannedAssetIds).toEqual([asset])
	expect(await source()).toContain(
		`@show ${asset} left\nguests as 客人: 真是她！ #b001\n@hide guests\nvoice as 客人: 外面还有人。 #b002\n@show ${asset} left\nguests as 客人: 她回来了！ #b003`,
	)
	const planned = project.store.getAsset(workId, asset)
	expect(planned?.metadata.characterId).toBe('guests')
	const brief = (assetId: string) =>
		assetBrief(project, ref, {
			kind: 'character',
			assetId,
			promptSummary: String(planned?.metadata.description),
		})
	expect(await brief(asset)).not.toContain('阿达')
	expect(await brief(neutral)).toContain('阿达')
})

it('plays the current draft, restores original framing at the boundary and does not accumulate cues on redelivery', async () => {
	const { project, submit, source, revision, play } = await fixture(
		`@move left right\n@zoom 1.35 target left\n${lines}`,
	)
	const options = { replaceScene: true, directives: [...directives] }
	const result = await submit(delivery, options)
	expect(result.details).toMatchObject({
		sceneUpdated: true,
		plannedAssetIds: [],
		directivesApplied: 5,
	})
	const beats = await play()
	expect(beats[1].stage.camera.zoom).toEqual({ scale: 1.18, target: 'right' })
	expect(beats[2].stage.camera.zoom).toEqual({ scale: 1.35, target: 'left' })
	expect(beats[3].actions).toMatchObject([
		{ name: 'shake', args: { strength: 0.35, duration: 0.25 } },
	])
	expect(beats[4]).toMatchObject({
		cue: { kind: 'wait' },
		advance: { kind: 'delay', seconds: 0.2 },
	})
	expect(beats[5].cue).toMatchObject({
		kind: 'text',
		position: { sentenceId: 'b005' },
	})
	const before = await source(),
		version = revision()
	for (const retry of [await submit(delivery), await submit(delivery, options)])
		expect(retry.details).toMatchObject({
			sceneUpdated: false,
			directivesApplied: 0,
		})
	expect(await source()).toBe(before)
	expect(revision()).toBe(version)
	expect(project.store.listAssets(workId)).toEqual([])
})

it.each([false, true])(
	'opening and first line remain one group across a timed wait (replaceScene: %s)',
	async (replaceScene) => {
		const { submit, source, revision, play } = await fixture(
			lines,
			'@bg road/day\n: 街上。 #a001',
		)
		const options = {
			replaceScene,
			directives: [directives[0], { ...directives[1], atLineId: 'b001' }],
		}
		const opening = [{ ...pause, atLineId: 'b001' }]
		await submit(opening, options)
		const original = await source()
		const version = revision()
		const retry = await submit(opening, options)
		expect(retry.details).toMatchObject({
			sceneUpdated: false,
			directivesApplied: 0,
		})
		expect(await source()).toBe(original)
		expect(revision()).toBe(version)
		const beat = (await play()).find((b) => b.cue.kind === 'wait')
		expect(beat?.stage.background?.assetId).toBe('hall/day')
		expect(beat?.stage.sprites.left?.assetId).toBe(neutral)
	},
)

it('自动制作只用单拍反应镜头，不能借补交延长、停顿或震屏', async () => {
	const { submit, source, play } = await fixture(lines, undefined, true)
	const result = await submit(
		[{ ...focus, untilLineId: 'b004' }, focus, impact, pause],
		{ directives: [...directives] },
	)
	expect(result.details?.directivesApplied).toBe(3)
	expect(await source()).not.toMatch(/@(wait|shake)/)
	const beats = await play()
	expect(beats.map((b) => b.stage.camera.zoom.scale)).toEqual([
		1, 1.18, 1, 1, 1,
	])
})

const exit = { op: 'hide', atLineId: 'b005', target: 'ada' } as const

it.each([false, true])(
	'keeps the exit before its pause on redelivery (replaceScene: %s)',
	async (replaceScene) => {
		const { submit, source, revision, play } = await fixture(lines)
		const options = { replaceScene, directives: [...directives, exit] }
		await submit(delivery, options)
		const first = await source()
		const version = revision()
		expect(first).toContain('@hide ada\n@wait 0.2')
		const retry = await submit(delivery, options)
		expect(retry.details).toMatchObject({
			sceneUpdated: false,
			directivesApplied: 0,
			scenes: [{ directivesApplied: 0 }],
		})
		expect(await source()).toBe(first)
		expect(revision()).toBe(version)
		const beats = await play()
		expect(beats[4].cue.kind).toBe('wait')
		expect(beats[4].stage.sprites).toEqual({})
	},
)

it('keeps a manual wait before the exit even when replacing the scene', async () => {
	const { submit, source, revision, play } = await fixture(
		lines.replace(': 对', '@wait 2 #cafe\n: 对'),
	)
	const options = { replaceScene: true, directives: [...directives, exit] }
	await submit([pause], options)
	const first = await source()
	const version = revision()
	expect(first).toContain('@wait 2 #cafe\n@hide ada')
	await submit([pause], options)
	expect(await source()).toBe(first)
	expect(revision()).toBe(version)
	const beats = await play()
	expect(beats[4].cue.kind).toBe('wait')
	expect(beats[4].stage.sprites).not.toEqual({})
	expect(beats[5].stage.sprites).toEqual({})
})

it.each([false, true])(
	'counts only new writes alongside repeated static cues (replaceScene: %s)',
	async (replaceScene) => {
		const { submit, source, revision } = await fixture(lines)
		const options = { replaceScene, directives: [...directives] }
		await submit(undefined, options)
		const first = await source()
		const version = revision()
		const retry = await submit(undefined, options)
		expect(retry.details).toMatchObject({
			sceneUpdated: false,
			directivesApplied: 0,
		})
		expect(revision()).toBe(version)
		const added = await submit([impact], options)
		expect(added.details).toMatchObject({
			sceneUpdated: true,
			directivesApplied: 1,
			scenes: [{ directivesApplied: 1 }],
		})
		expect(added.content[0]).toMatchObject({
			text: expect.stringContaining('已校验 2 条舞台指令；添加 1 处动作'),
		})
		expect(await source()).toBe(
			first.replace(': 杯子', '@shake strength 0.35 duration 0.25\n: 杯子'),
		)
	},
)

it('leaves a manual shot and wait intact, rejects malformed boundaries and corrects only new conflicts', async () => {
	const body = `@show ${neutral} left\n${lines.replace(': 我', '@zoom 1.6 target left\n: 我').replace(': 对', '@wait 2 #cafe\n: 对')}`
	const { submit, source, revision } = await fixture(body)
	const original = await source(),
		version = revision()
	await submit()
	const skipped = await submit([
		focus,
		{ ...focus, untilLineId: 'b004' },
		{ ...focus, untilLineId: 'b001' },
		{ op: 'focus', target: 'ada', atLineId: 'b004' },
		{ ...focus, atLineId: 'cafe', untilLineId: 'b005' },
		{ ...pause, atLineId: 'dead' },
		{ ...impact, target: 'ada' },
		pause,
	])
	expect(skipped.details).toMatchObject({
		sceneUpdated: false,
		directivesApplied: 0,
	})
	expect(await source()).toBe(original)
	expect(revision()).toBe(version)
	const result = await submit([focus, pause, impact, impact])
	expect(result.details?.scenes[0].warning).toContain('#b002')
	expect(await source()).toBe(
		original.replace(': 杯子', '@shake strength 0.35 duration 0.25\n: 杯子'),
	)
})

it('does not use a drawn CG behind an unavailable foreground as evidence for an impact', async () => {
	const { submit, source } = await fixture(
		`@bg hall/day\n@cg cg-hall\n@fg ada/dress/smile\n${lines.replace(': 对', '@fg none\n: 对')}`,
	)
	const original = await source()
	const result = await submit([impact, { ...impact, atLineId: 'b005' }])
	expect(result.details?.scenes[0].warning).toContain('#b004')
	expect(await source()).toBe(
		original.replace(': 对', '@shake strength 0.35 duration 0.25\n: 对'),
	)
})

it('checks inherited cast and synthetic exits against playback without serializing compiler actions', async () => {
	const { submit, source, play } = await fixture(
		lines,
		`@bg hall/day\n@show ${neutral} left\n@cg cg-hall\n: 等着。 #b002`,
	)
	await submit([focus, impact], {
		directives: [{ op: 'bg', asset: 'road/day', atLineId: '' }],
	})
	const draft = await source()
	expect(draft).not.toMatch(/@(hide|zoom|cg)/)
	const beats = await play()
	expect(beats[1].stage).toMatchObject({ cg: null, sprites: {} })
	expect(beats[1].actions.map((a) => a.name)).toEqual(['bg', 'cg', 'hide'])
	expect(beats[4].actions[0].name).toBe('shake')
})

it.each([
	'@face ada/dress/smile',
	'@hide ada',
	'@cg cg-hall',
	'@fg cg-hall',
	'@move left right',
])(
	'skips focus when the target becomes unavailable before restoration: %s',
	async (action) => {
		const { submit, source } = await fixture(
			`@show ${neutral} left\n${lines.replace(': 我', `${action}\n: 我`)}`,
		)
		const original = await source()
		await submit([{ ...focus, untilLineId: 'b004' }, pause])
		expect(await source()).toMatch(/@wait 0.2 #[a-f0-9]{4}/)
		expect((await source()).replace(/@wait 0\.2 #[a-f0-9]{4}\n/, '')).toBe(
			original,
		)
	},
)
