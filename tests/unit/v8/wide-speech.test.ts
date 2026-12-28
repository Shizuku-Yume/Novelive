import { join } from 'node:path'
import { formatVersion, projectFiles } from '@novelive/format/model'
import { openPackage } from '@novelive/format/package/codec'
import { toPlaybackBeats } from '@novelive/format/playback'
import {
	compileScript,
	formatScript,
	parseScript,
	withExtraSpeakers,
} from '@novelive/format/script'
import { expect, it } from 'vitest'
import type { CommandOutput } from '../../../packages/creator/src/contract'
import { createArtDirectTool } from '../../../packages/creator/src/crew/tools/art/direct'
import { screenDraft } from '../../../packages/creator/src/crew/tools/art/screening'
import { applyVoiceSources } from '../../../packages/creator/src/crew/tools/art/wide-speech'
import { createScriptTools } from '../../../packages/creator/src/crew/tools/script'
import { publishChapter } from '../../../packages/creator/src/domain/publication'
import {
	type ScreeningDraft,
	screeningTimeline,
	visibleLineKeys,
} from '../../../packages/creator/src/domain/screening'
import { loadPlayerChapter } from '../../../packages/creator/src/project/player'
import { InstalledPackages } from '../../../packages/creator/src/share/installed'
import {
	exportProject,
	importProject,
	previewExport,
} from '../../../packages/creator/src/share/project'
import {
	amend,
	changeSpeaker,
	encode,
	lineText,
	readLine,
	readScene,
	speakerLabel,
} from '../../../packages/ui/src/features/script/document'
import { makeProject } from '../../fixtures/crew-decisions'
import { tempdir } from '../../fixtures/tempdir'
import {
	chapterId,
	ref,
	scene,
	sceneId,
	volumeId,
	workId,
} from '../../fixtures/v8-k6'
import { scope } from '../../fixtures/work-packages/series'

const opening = 'scene 城外\nsource p0001-p0001\n\n'
const surround = `: 骑队从四面围来。 #f931
: 一人提刀冲上前来。 #8b52
dao_zei as 提刀贼: 你往哪里走？ #423f
datiezhui as 客: 来！ #2ada
: 一击。 #1e77`
const source = { lineId: '423f', source: '围上来的骑队中' }

it('a roster with only the central rider cannot identify a second voice on the same picture', async () => {
	const root = await tempdir('nl-riders-')
	using p = await makeProject(join(root, 'book'), workId, 1)
	await scene(p, surround)
	const { sessionId } = p.store.createSession({
		workId,
		role: 'director',
		anchorKind: 'chapter',
		anchorId: chapterId,
		origin: 'pipeline',
		title: '骑阵',
	})
	const tool = createArtDirectTool({
		project: p,
		sessionId,
		workId,
		volumeId,
		role: 'director',
	})
	const offscreen = [{ lineId: '423f', characterId: 'dao_zei' }]
	const shot = {
		sceneId,
		offscreen,
		directives: [
			{ op: 'cg' as const, asset: 'cg-surround', atLineId: 'f931' },
			{ op: 'cg' as const, asset: 'none', atLineId: '1e77' },
		],
		newAssets: [
			{
				kind: 'cg' as const,
				id: 'cg-surround',
				name: '包围',
				description: '一人被骑队包围',
				characters: ['datiezhui'],
			},
		],
	}
	const first = await tool.execute('first', {
		chapterId,
		summary: '骑阵喊话',
		scenes: [shot],
	})
	expect(first.isError).toBe(true)
	expect(first.content[0]).toMatchObject({
		text: expect.stringMatching(/#423f.*voiceSources/),
	})
	expect(p.store.getAsset(workId, 'cg-surround')).toBeFalsy()
	const result = await tool.execute('second', {
		chapterId,
		summary: '骑队中有人开口',
		scenes: [{ ...shot, voiceSources: [source] }],
	})
	expect(result.isError, JSON.stringify(result.content)).not.toBeTruthy()
	expect(result.details?.plannedAssetIds).toEqual(['cg-surround'])
	p.store.appendSessionEntry({
		sessionId,
		kind: 'tool',
		actor: 'director',
		content: {
			message: { role: 'toolResult', toolName: 'art_direct', ...result },
		},
	})
	const nvs = (await p.readFile(projectFiles.scene(ref, sceneId))).toString()
	expect(visibleLineKeys(nvs)).toEqual(visibleLineKeys(opening + surround))
	const input: ScreeningDraft = {
		workId,
		chapterId,
		paragraphIds: ['p0001'],
		speakerNames: { dao_zei: '提刀贼', datiezhui: '客' },
		customMarks: [],
		scenes: [{ sceneId, nvs }],
		registry: {
			formatVersion,
			entries: [
				{
					id: 'cg-surround',
					type: 'cg' as const,
					path: 'riders.webp',
					status: 'drawn' as const,
					aliases: [],
					depicts: { characters: ['datiezhui'] },
				},
			],
		},
	}
	expect(
		screeningTimeline(input).timeline.map((row) => [
			row.evidence.lineId,
			row.evidence.speaker,
			row.state.cg ?? null,
		]),
	).toEqual([
		['f931', '', 'cg-surround'],
		['8b52', '', 'cg-surround'],
		['423f', '提刀贼 · 〔围上来的骑队中〕', 'cg-surround'],
		['2ada', '客', 'cg-surround'],
		['1e77', '', null],
	])
	expect(
		screenDraft(input, p).findings.filter(
			(f) => f.kind === 'unfocused' || f.kind === 'misattributed',
		),
	).toEqual([])
	const before = {
		...input,
		scenes: [{ sceneId, nvs: nvs.replace(` · 〔${source.source}〕`, '') }],
	}
	expect(
		screenDraft(before, p).findings.filter((f) => f.kind === 'unfocused'),
	).toMatchObject([{ from: '423f', subject: '提刀贼' }])
	const revised = await tool.execute('revise', {
		chapterId,
		summary: '改用正文中的方位',
		scenes: [
			{
				sceneId,
				directives: [],
				voiceSources: [{ ...source, source: '骑队中' }],
			},
		],
	})
	expect(revised.isError, JSON.stringify(revised.content)).not.toBeTruthy()
	const next = (await p.readFile(projectFiles.scene(ref, sceneId))).toString()
	expect(next).toBe(nvs.replace(source.source, '骑队中'))
	expect(revised.details?.scenes[0].offscreen).toEqual(offscreen)
	const reaction = await tool.execute('reaction', {
		chapterId,
		summary: '只留听者',
		scenes: [
			{
				sceneId,
				replaceScene: true,
				directives: shot.directives,
				offscreen: [
					{ ...offscreen[0], reaction: '此时不让观众知道问话人隐在何处。' },
				],
			},
		],
	})
	expect(reaction.isError, JSON.stringify(reaction.content)).not.toBeTruthy()
	expect((await p.readFile(projectFiles.scene(ref, sceneId))).toString()).toBe(
		before.scenes[0].nvs,
	)
})

it('separates group art from a close pair, ordinary dimmed portraits and concealed faces', () => {
	const ids = ['guest', 'kong', 'another', 'ma', 'general', 'man']
	const input: ScreeningDraft = {
		workId,
		chapterId,
		paragraphIds: ['p0001'],
		speakerNames: Object.fromEntries(ids.map((id) => [id, id])),
		customMarks: [],
		scenes: [
			{
				sceneId,
				nvs:
					opening +
					`@cg cg-bar
guest as 酒客: 你又来了。 #0938
guest as 酒客 · 〔柜台前〕: 看他！ #9185
@cg cg-clasp
kong: 我没有。 #1111
guest as 酒客: 是吗？ #2222
@cg none
@show general/coat/neutral left
: 白甲人拦在跟前。 #2af3
@show ma/coat/neutral right
ma as 马成龙: 休走！ #85a5
: 两人交手。 #0310
@hide general
@show man/coat/neutral left
@shadow man on
: 那人竖起衣领。 #9d20
man as 竖领男子: 等一下。 #1382`,
			},
		],
		registry: {
			formatVersion,
			entries: [
				...ids.map((id) => ({
					id: `${id}/coat/neutral`,
					type: 'character' as const,
					path: `${id}.webp`,
					status: 'drawn' as const,
					aliases: [],
				})),
				...['cg-bar', 'cg-clasp'].map((id) => ({
					id,
					type: 'cg' as const,
					path: `${id}.webp`,
					status: 'drawn' as const,
					aliases: [],
					depicts: { characters: ids.slice(0, id === 'cg-bar' ? 3 : 2) },
				})),
			],
		},
	}
	expect(
		screenDraft(input).findings.filter((f) => f.kind === 'unfocused'),
	).toMatchObject([{ from: '0938', subject: '酒客' }])
	const { timeline } = screeningTimeline(input)
	expect(timeline[1].state.cg).toBe('cg-bar')
	expect(timeline[5].state.sprites.right?.assetId).toBe('ma/coat/neutral')
	expect(timeline.at(-1)?.state.sprites.left?.shadow).toBe(true)
	expect(timeline.at(-1)?.evidence.speaker).toBe('竖领男子')
})

it('round trips local aliases without copying them to the next line or changing a review key', () => {
	const raw =
		opening +
		'man as 竖领男子（陌生人）: 你好。 #1382\nman: 等等。 #1234\n: 灯亮了。 #5678\n'
	const base = parseScript(raw).scenes[0]
	const request = { lineId: '1382', source: '街角' }
	const labeled = applyVoiceSources(base, [request])
	const nvs = formatScript([labeled])
	expect(visibleLineKeys(nvs)).toEqual(visibleLineKeys(raw))
	expect(
		withExtraSpeakers({}, parseScript(nvs).scenes, () => undefined),
	).toEqual({ man: '竖领男子（陌生人）' })
	const edited = readScene({ sceneId, sourceIds: ['p0001'], nvs })
	edited.lines[0] = amend(edited.lines[0], { body: '早上好。' })
	expect(encode(edited).nvs).toBe(nvs.replace('你好。', '早上好。'))
	expect(
		formatScript([applyVoiceSources(parseScript(nvs).scenes[0], [], true)]),
	).toBe(raw)
	for (const bad of [
		[request, request],
		[{ ...request, lineId: '5678' }],
		[{ ...request, lineId: 'abcd' }],
		[{ ...request, source: '楼上:\n@hide man' }],
		[{ ...request, source: '  ' }],
	])
		expect(() => applyVoiceSources(base, bad)).toThrow()
})

it('rejects the hidden identity and the displayed alias as a voice location', () => {
	const original = parseScript(opening + 'mother as 女声: 等等。 #57c5')
		.scenes[0]
	for (const source of ['母亲', ' 女声 ']) {
		expect(() =>
			applyVoiceSources(original, [{ lineId: '57c5', source }], false, {
				mother: '母亲',
			}),
		).toThrow(/#57c5.*方位/)
	}
})

it('edits a name independently of its location and clears the location on reassignment', () => {
	const line = readLine('mother as 〔楼下〕 · 母亲: 快！ #57c5', [], '57c5')
	expect(line.alias).toBe('')
	expect(line.voiceSource?.source).toBe('楼下')
	const hidden = amend(line, { alias: '陌生人' }, '母亲')
	expect(speakerLabel(hidden, '母亲')).toBe('陌生人 · 〔楼下〕')
	const compiled = compileScript(opening + lineText(hidden), {
		sceneIds: [sceneId],
		paragraphIds: ['p0001'],
		speakers: ['mother'],
		assets: [],
	})
	if (!compiled.ok) throw new Error(JSON.stringify(compiled.diagnostics))
	expect(
		toPlaybackBeats(chapterId, compiled.scenes, { mother: '母亲' })[0].cue,
	).toMatchObject({
		text: { speaker: 'mother', displayName: '陌生人 · 〔楼下〕' },
	})
	const moved = amend(hidden, { voiceSource: { source: '楼梯口' } }, '母亲')
	expect(lineText(moved)).toBe('mother as 陌生人 · 〔楼梯口〕: 快！ #57c5')
	expect(lineText(amend(moved, { alias: '' }, '母亲'))).toBe(
		'mother as 〔楼梯口〕 · 母亲: 快！ #57c5',
	)
	expect(lineText(amend(moved, { voiceSource: undefined }))).toBe(
		'mother as 陌生人: 快！ #57c5',
	)
	expect(lineText(changeSpeaker(moved, 'father'))).toBe('father: 快！ #57c5')
	expect(lineText(amend(moved, { inner: true }))).toBe(
		'mother (inner) as 陌生人: 快！ #57c5',
	)
})

it('selected-line authority permits dialogue text but cannot add, remove or rewrite the performed source or fallback', async () => {
	const root = await tempdir('nl-selected-location-')
	using p = await makeProject(join(root, 'book'), workId, 1)
	await scene(
		p,
		'mother as 〔楼下〕 · 母亲: 快！ #57c5\nmother as 女声: 等等。 #3fe7',
	)
	const file = projectFiles.scene(ref, sceneId)
	const before = (await p.readFile(file)).toString()
	const { sessionId } = p.store.createSession({
		workId,
		role: 'writer',
		anchorKind: 'chapter',
		anchorId: chapterId,
		origin: 'user',
		title: '修改台词',
	})
	const chapter = p.store.getChapter(workId, chapterId)
	if (!chapter) throw new Error('Missing chapter')
	const tool = createScriptTools({
		project: p,
		workId,
		volumeId,
		role: 'writer',
		sessionId,
		manualTurn: {
			current: {
				authority: 'selected_lines',
				entryId: 'selection',
				chapterId,
				sceneId,
				revision: chapter.revision,
				lineIds: ['57c5', '3fe7'],
			},
		},
	}).find((t) => t.name === 'edit_scene')
	if (!tool) throw new Error('Missing edit_scene')
	const edit = (lineId: string, newLine: string) =>
		tool.execute('edit', {
			chapterId,
			sceneId,
			mode: 'replace_lines',
			edits: [{ lineId, newLine }],
		})
	for (const [id, replacement] of [
		['57c5', 'mother: 来！'],
		['57c5', 'mother as 〔屋外〕 · 母亲: 来！'],
		['57c5', 'mother as 〔楼下〕 · 客人: 来！'],
		['3fe7', 'mother as 女声 · 〔屋外〕: 来！'],
	]) {
		expect((await edit(id, replacement)).details).toMatchObject({ ok: false })
		expect((await p.readFile(file)).toString()).toBe(before)
	}
	expect(
		(await edit('57c5', 'mother as 〔楼下〕 · 母亲: 快来！')).details,
	).toMatchObject({ ok: true })
	expect((await p.readFile(file)).toString()).toBe(
		before.replace('快！', '快来！'),
	)
})

it('resolves the actual name on preview, package install and editable reimport without leaking a later identity', async () => {
	const root = await tempdir('nl-speaker-package-')
	using p = await makeProject(join(root, 'book'), workId, 1)
	await p.write(projectFiles.character(scope, 'mother'), {
		formatVersion,
		entries: [{ id: 'mother', name: '母亲', aliases: [], status: 'confirmed' }],
	})
	const original = parseScript(
		opening +
			'mother as 女声: 快！ #57c5\nmother: 快点！ #3fe7\nmother: 开门。 #eeee',
	).scenes[0]
	const nvs = formatScript([
		applyVoiceSources(
			original,
			['57c5', '3fe7'].map((lineId) => ({ lineId, source: '楼下' })),
			false,
			{ mother: '母亲' },
		),
	])
	await p.writeFile(projectFiles.scene(ref, sceneId), nvs)
	expect((await publishChapter(p, ref, 'production')).changed).toBe(true)
	function check(
		result: Omit<CommandOutput<'production.playerChapter'>, 'linked'>,
	) {
		const compiled = compileScript(result.script, {
			paragraphIds: result.chapter.paragraphIds,
			sceneIds: result.chapter.sceneIds,
			assets: result.registry.entries,
			speakers: result.speakers,
		})
		if (!compiled.ok) throw new Error(JSON.stringify(compiled.diagnostics))
		expect(
			toPlaybackBeats(chapterId, compiled.scenes, result.speakerNames).map(
				({ cue }) =>
					cue.kind === 'text' && [cue.text.speaker, cue.text.displayName],
			),
		).toEqual([
			['mother', '女声 · 〔楼下〕'],
			['mother', '母亲 · 〔楼下〕'],
			['mother', '母亲'],
		])
	}
	const cache = join(root, 'cache')
	check(await loadPlayerChapter(p.root, workId, cache))
	const { manifestId } = await previewExport({ projectRoot: p.root, scope })
	const destination = join(root, 'voice.novelive')
	await exportProject({ manifestId, destination })
	const library = await InstalledPackages.open(root, root)
	const { packageId } = await library.inspectPackage(destination)
	await library.install(
		destination,
		[],
		packageId,
		async (_, publish) => {
			await publish()
		},
		async () => {
			throw new Error('unexpected removal')
		},
	)
	check(await library.chapter(workId, 1))
	using archive = await openPackage(destination)
	const copy = await importProject(archive, root, root)
	check(await loadPlayerChapter(copy.projectRoot, copy.workIds[0], cache))
})
