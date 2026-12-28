import { readFileSync } from 'node:fs'
import { compile } from '@earendil-works/pi-schema'
import { expect, test } from 'vitest'
import { chapterSchema, musicTrack } from '../../packages/format/src/model'
import {
	compileEditorScript,
	compileScript,
	editScriptLine,
	formatScript,
	parseScript,
	readNarrationForm,
	sceneAudio,
	sceneSchema,
} from '../../packages/format/src/script'
import { context } from '../fixtures/script/context'

const fixture = readFileSync(
	new URL('../fixtures/script/synthetic.nvs', import.meta.url),
	'utf8',
)
const scalarContext = { ...context, paragraphIds: ['p0001'] }
const single = (body: string) => `scene 窗边\nsource p0001\n${body}\n`
const storedIds = ['aaaabbbb', 'ccccdddd']

test('normalizes BOM, CRLF and one outer fence, parses structured tags and validates AST schema', () => {
	const wrapped = ['\uFEFF```nvs', fixture.trimEnd(), '```', '']
		.join('\r\n')
		.replace(/(?<!\r)\n/g, '\r\n')
	const parsed = parseScript(wrapped, context)
	expect(parsed.diagnostics).toEqual([])
	for (const scene of parsed.scenes)
		expect(compile(sceneSchema).check(scene)).toBe(true)
	expect(parsed.scenes[0]).toMatchObject({
		line: 2,
		col: 1,
		source: { from: 'p0001', to: 'p0001' },
	})
	expect(parsed.scenes[0].lines[4]).toMatchObject({
		kind: 'dialogue',
		speaker: 'traveler',
		alias: '访客',
		click: false,
		content: expect.arrayContaining([
			{ type: 'pause', seconds: 0.6 },
			{ type: 'open', name: 'ruby', argument: 'ま' },
			{ type: 'close', name: 'speed' },
		]),
	})
	expect(parsed.scenes[1].lines[2]).toMatchObject({
		kind: 'inner',
		content: expect.arrayContaining([
			{ type: 'text', text: '像是从墙里传出。 {？}' },
		]),
	})
})

test('whole-line forms preserve nested marks, custom names and manual advancement', () => {
	const script = single(
		[
			': {form letter}{ruby あさ}朝{/ruby}{wait 0.2}に。{/form} cont #aa40',
			': {form signature}A.{/form} #42f1',
			': {form announcement}Act II{/form} #0010',
			': {form}普通标记{/form} #0011',
		].join('\n'),
	)
	const options = { ...scalarContext, customMarks: ['form'] }
	const parsed = parseScript(script, options)
	expect(parsed.diagnostics).toEqual([])
	const encoded = formatScript(parsed.scenes)
	expect(encoded).toContain(script.slice(script.indexOf(': ')))
	const compiled = compileScript(encoded, options)
	if (!compiled.ok) throw new Error(JSON.stringify(compiled.diagnostics))
	expect(compiled.scenes[0].beats.map((beat) => beat.advance.kind)).toEqual([
		'auto',
		'click',
		'click',
		'click',
	])
})

test('retains the selected form in an empty draft but requires text to publish it', () => {
	const empty = '{form letter}{/form}'
	expect(readNarrationForm(empty)).toEqual({ form: 'letter', body: '' })
	expect(
		parseScript(single(`: ${empty} #aa40`)).diagnostics.map((d) => d.code),
	).toEqual(['E_LINE'])
})

test.each([
	': {form letter}一半{/form}是旁白。',
	': {form letter}信里的{form signature}名字{/form}{/form}',
	': {form unknown}未知{/form}',
	': {form signature}{wait 0.2}{/form}',
	'traveler (inner): {form letter}谁的信？{/form}',
	'@caption {form announcement}第二幕{/form}',
])('rejects invalid form placement: %s', (line) => {
	expect(compileScript(single(line), scalarContext).ok).toBe(false)
})

test.each(['rain', 'wind', 'crowd', 'fire', 'insects'])(
	'round-trips %s and music around stage setup without extra actions or beats',
	(sound) => {
		const body = `@sound ${sound}\n@bg room/dusk\n@music night_1\n@wait #aaaa`
		const parsed = parseScript(single(body))
		expect(parsed.diagnostics).toEqual([])
		expect(compile(sceneSchema).check(parsed.scenes[0])).toBe(true)
		const nvs = formatScript(parsed.scenes)
		expect(nvs).toContain(body)
		const [scene] = compileEditorScript([{ sceneId: storedIds[0], nvs }], {
			...scalarContext,
			musicIds: new Set(['night_1']),
		})
		expect(scene.audio).toEqual({ sound, music: 'night_1' })
		expect(scene.beats).toMatchObject([
			{ actions: [{ name: 'bg' }], line: { type: 'wait', id: 'aaaa' } },
		])
	},
)

test('explicit stops remain in source but neither silence nor audio creates a beat', () => {
	const result = compileScript(
		`${single('@music night\n@sound wind')}scene 二\nsource p0002\n@music none\n@sound none\n: 静。\nscene 三\nsource p0003\n: 还是静。`,
		{ ...scalarContext, paragraphIds: ['p0001', 'p0002', 'p0003'], assets: [] },
	)
	if (!result.ok) throw new Error(JSON.stringify(result.diagnostics))
	const [first, stopped, legacy] = result.scenes
	expect(first.beats).toEqual([])
	expect(first.audio).toEqual({ sound: 'wind', music: 'night' })
	expect(stopped.audio).toBeUndefined()
	expect(legacy.audio).toBeUndefined()
	expect(sceneAudio(stopped.scene)).toEqual({})
	expect(sceneAudio(legacy.scene)).toBeUndefined()
	expect(formatScript([stopped.scene])).toContain('@music none\n@sound none')
})

test.each([
	'@sound',
	'@sound waves',
	'@sound fire fade 1',
	'@music',
	'@music ../night.wav',
	'@music https://example.invalid/track',
	'@music night #1234',
	'@music none\n@bg room/dusk\n@music night',
	'@sound rain\n@sound none',
	'@wait 1\n@sound rain',
	'@caption 序章\n@music none',
	': 清晨。\n@bg room/dusk\n@sound wind',
])('rejects malformed, duplicate or late audio: %s', (body) => {
	const result = compileScript(single(body), scalarContext)
	expect(result.ok).toBe(false)
	expect(result.diagnostics[0]).toMatchObject({
		line: body.split('\n').length + 2,
		code: expect.stringMatching(/^E_(ARGUMENT|COMMAND)$/),
	})
})

test('publication checks music against the work catalogue, not the image registry', () => {
	const options = { ...scalarContext, musicIds: new Set<string>() }
	const result = compileScript(single('@music night\n: 夜。'), options)
	expect(result.ok).toBe(false)
	expect(result.diagnostics).toMatchObject([{ code: 'E_ARGUMENT', line: 3 }])
	expect(compileScript(single('@music none\n: 夜。'), options).ok).toBe(true)
})

test('changing sound preserves existing sentence IDs and scene-top edits stay below cues', () => {
	const prior = parseScript(single(': 一。 #aaaa\n: 二。 #bbbb')).scenes
	const nvs = single('@music night\n@sound rain\n: 一。\n: 二。')
	const result = compileScript(nvs, { ...scalarContext, previous: prior })
	if (!result.ok) throw new Error(JSON.stringify(result.diagnostics))
	const scene = result.scenes[0]
	expect(scene.beats.map(({ line }) => line?.id)).toEqual(['aaaa', 'bbbb'])
	const sceneId = storedIds[0]
	const files = [{ sceneId, nvs: formatScript([scene.scene]) }]
	const moved = editScriptLine(
		files,
		sceneId,
		{
			kind: 'move',
			lineId: 'bbbb',
			afterLineId: null,
			block: ['bbbb'],
		},
		scalarContext,
	)
	expect(moved.nvs).toContain('@sound rain\n: 二。 #bbbb\n: 一。 #aaaa')
	const inserted = editScriptLine(
		files,
		sceneId,
		{
			kind: 'insert',
			lineId: 'cccc',
			afterLineId: null,
			text: ': 零。 #cccc',
		},
		scalarContext,
	)
	expect(inserted.nvs).toContain('@sound rain\n: 零。 #cccc\n: 一。 #aaaa')
})

test.each([
	{ lineId: 'a002', afterLineId: 'a001' },
	{ lineId: 'a001', afterLineId: null },
])(
	'adjacent moves preserve mixed line endings without an edit: $lineId',
	({ lineId, afterLineId }) => {
		const sceneId = storedIds[0]
		const nvs = single('@sound rain\n: A #a001\r\n: B #a002\n: C #a003')
		const result = editScriptLine(
			[{ sceneId, nvs }],
			sceneId,
			{
				kind: 'move',
				lineId,
				afterLineId,
				block: [lineId],
			},
			scalarContext,
		)
		expect(result).toMatchObject({ nvs, previous: '', next: '' })
	},
)

test('moving to the top keeps interleaved opening directions on their original beat', () => {
	const sceneId = storedIds[0]
	const nvs = single(
		'@bg room/dusk\n@sound rain\n@shake\n@music night\n: 一。 #aaaa\n: 二。 #bbbb',
	)
		.trimEnd()
		.replaceAll('\n', '\r\n')
	const moved = editScriptLine(
		[{ sceneId, nvs }],
		sceneId,
		{
			kind: 'move',
			lineId: 'bbbb',
			afterLineId: null,
			block: ['bbbb'],
		},
		scalarContext,
	)
	expect(moved.nvs.endsWith('#aaaa')).toBe(true)
	const [scene] = compileEditorScript(
		[{ sceneId, nvs: moved.nvs }],
		scalarContext,
	)
	expect(scene.audio).toEqual({ sound: 'rain', music: 'night' })
	expect(scene.beats).toMatchObject([
		{ line: { id: 'bbbb' }, actions: [] },
		{ line: { id: 'aaaa' }, actions: [{ name: 'bg' }, { name: 'shake' }] },
	])
})

test('music metadata excludes paths, invalid content addresses and reserved IDs', () => {
	const schema = compile(musicTrack)
	const track = {
		id: 'night',
		title: '夜',
		mood: '',
		contentId: 'a'.repeat(64),
		extension: 'wav',
		bytes: 48,
	}
	expect(schema.check(track)).toBe(true)
	for (const invalid of [
		{ path: 'track.wav' },
		{ contentId: '../track' },
		{ extension: 'exe' },
		{ id: 'none' },
		{ id: 'a/b' },
		{ bytes: 0 },
		{ mood: 'a\nb' },
	])
		expect(schema.check({ ...track, ...invalid })).toBe(false)
})

test('compiles visual commands to beats, resolves defaults and carries cast across scenes', () => {
	const result = compileScript(fixture, { ...context, sceneIds: storedIds })
	if (!result.ok) throw new Error(JSON.stringify(result.diagnostics))
	const first = result.scenes[0].beats
	const second = result.scenes[1].beats
	expect(first.map(({ advance }) => advance)).toEqual([
		{ kind: 'auto' },
		{ kind: 'auto' },
		{ kind: 'click' },
		{ kind: 'click' },
	])
	expect(first[0].actions[0]).toMatchObject({
		args: { transition: 'fade', duration: 1.5 },
	})
	expect(first[0].actions[3]).toMatchObject({
		args: { easing: 'ease-in-out', duration: 0.3 },
	})
	expect(first[3].actions.map(({ name }) => name)).toEqual([
		'zoom',
		'particle',
		'mask',
		'camera',
		'filter',
		'cg',
	])
	expect(first[3].actions[0].args).toEqual({
		scale: 1.08,
		target: 'center',
		duration: 1,
		easing: 'ease-out',
	})
	expect(second[0].actions[0]).toMatchObject({
		args: { transition: 'none', duration: 0.5 },
	})
	expect(second[0].actions[1].assets).toEqual([
		{ id: 'traveler/coat/smile', slot: 'left' },
	])
	expect(second[1].actions[1].assets).toEqual([
		{ id: 'traveler/cloak/calm', slot: 'left' },
	])
	expect(second[1].advance).toEqual({ kind: 'delay', seconds: 0.2 })
	expect(second.at(-1)).toMatchObject({
		actions: [{ name: 'camera' }],
		advance: { kind: 'auto' },
	})
	expect(second.at(-1)?.line).toBeUndefined()
})

test('formats legacy and named options canonically and retains file and sentence IDs on recompile', () => {
	const initial = compileScript(fixture, { ...context, sceneIds: storedIds })
	if (!initial.ok) throw new Error(JSON.stringify(initial.diagnostics))
	const canonical = formatScript(initial.scenes.map(({ scene }) => scene))
	expect(canonical).toContain('@bg room/dusk transition fade duration 1.5\n')
	expect(canonical).toContain(
		'@zoom 1.08 target center duration 1 easing ease-out\n',
	)
	expect(canonical).toContain(' cont #a3f9\n')
	const parsed = compileScript(canonical, { ...context, sceneIds: storedIds })
	if (!parsed.ok) throw new Error(JSON.stringify(parsed.diagnostics))
	expect(formatScript(parsed.scenes.map(({ scene }) => scene))).toBe(canonical)
	expect(parsed.scenes.map(({ scene }) => scene.id)).toEqual(storedIds)
})

test('retains IDs by position and prefix, rolls over collisions, and reserves removed IDs', () => {
	const initial = compileScript(single('traveler: 旧句 #a3f9\n@wait #1111'), {
		...scalarContext,
		sceneIds: [storedIds[0]],
	})
	if (!initial.ok) throw new Error(JSON.stringify(initial.diagnostics))
	const replacement = compileScript(single('traveler: 改写\n: 新行\n@wait'), {
		...scalarContext,
		previous: initial.scenes.map(({ scene }) => scene),
		makeId: () => '1111',
	})
	if (!replacement.ok) throw new Error(JSON.stringify(replacement.diagnostics))
	expect(replacement.scenes[0].scene.id).toBe(storedIds[0])
	const saved = formatScript([replacement.scenes[0].scene])
	expect(saved).toContain('traveler: 改写 #a3f9')
	expect(saved).toContain(': 新行 #0000')
	expect(saved).toContain('@wait #0001')
})

test('reports source, command, argument, tag and duplicate IDs at original input coordinates', () => {
	const input = [
		'\uFEFF```nvs',
		'scene 甲',
		'source p0001',
		'  @wrong',
		'  @bg room/dusk duration -1',
		'  : {oops}话 #a3f9',
		'  @wait #a3f9',
		'scene 乙',
		'  source p0000',
		'```',
	].join('\r\n')
	expect(
		parseScript(input).diagnostics.map(({ code, line, col }) => [
			code,
			line,
			col,
		]),
	).toEqual([
		['E_COMMAND', 4, 3],
		['E_ARGUMENT', 5, 26],
		['E_TAG', 6, 5],
		['E_DUPLICATE_ID', 7, 9],
		['E_SOURCE', 9, 10],
	])
	expect(
		parseScript('```nvs\nscene 甲\nsource p0001').diagnostics[0],
	).toMatchObject({ code: 'E_FENCE', line: 1, col: 1 })
})

test('rejects out-of-range and reversed source ranges, only warns about gaps', () => {
	for (const [input, code] of [
		[single(': 话').replace('p0001', 'p0010'), 'E_SOURCE_RANGE'],
		[single(': 话').replace('p0001', 'p0002-p0001'), 'E_SOURCE_RANGE'],
		[
			`${single(': 话')}scene 乙\nsource p0001-p0002\n: 话`,
			'W_SOURCE_COVERAGE',
		],
		[single(': 话'), 'W_SOURCE_COVERAGE'],
	])
		expect(compileScript(input, context)).toMatchObject({
			ok: code.startsWith('W_'),
			diagnostics: expect.arrayContaining([expect.objectContaining({ code })]),
		})
})

test.each([
	['p9999', 'p10000'],
	['p99999', 'p100000'],
])(
	'uses the same paragraph IDs in scene source and chapter metadata: %s–%s',
	(from, to) => {
		const result = compileScript(`scene 末尾\nsource ${from}-${to}\n: 话`, {
			...context,
			paragraphIds: [from, to],
		})
		expect(result.ok).toBe(true)
		expect(
			compile(chapterSchema).check({
				formatVersion: 1,
				chapterId: 'chapter1',
				title: '末尾',
				paragraphIds: [from, to],
				sceneIds: [],
				cg: [],
			}),
		).toBe(true)
	},
)

test('validates asset types, ambiguous aliases, stage presence and speakers separately', () => {
	const result = compileScript(
		single(
			'@cg cg-missing\n@show traveler/coat/calm left\n@bg room/dusk\n@face stranger/sly\nunknown: 话',
		),
		{
			...scalarContext,
			assets: [
				...context.assets.filter(({ id }) => id !== 'room/dusk'),
				{ ...context.assets[1], id: 'room/dusk', type: 'character' },
			],
		},
	)
	expect(result).toMatchObject({ ok: false })
	expect(result.diagnostics.map(({ code, line }) => [code, line])).toEqual([
		['E_ASSET', 3],
		['E_ASSET', 5],
		['W_STAGE', 6],
		['E_SPEAKER', 7],
	])
	const alias = 'room/evening'
	expect(
		compileScript(single(`@bg ${alias}\ntraveler: 话`), {
			...scalarContext,
			assets: context.assets.map((entry) => ({ ...entry, aliases: [alias] })),
		}),
	).toMatchObject({ ok: false, diagnostics: [{ code: 'E_ASSET' }] })
	expect(
		compileScript(single('traveler: 话'), { ...scalarContext, assets: [] }).ok,
	).toBe(true)
})

test('keeps long lines as warnings but rejects mismatched tags, bad numeric ranges and upper-case IDs', () => {
	const long = compileScript(single(`: ${'字'.repeat(91)}`), scalarContext)
	expect(long).toMatchObject({
		ok: true,
		diagnostics: [{ code: 'W_LINE_LONG', line: 3, col: 3 }],
	})
	const invalid = compileScript(
		single('@shake strength 1.2\n@wait -0.1\n: {speed 0}字{/speed} #ABCD'),
		scalarContext,
	)
	expect(invalid.ok).toBe(false)
	expect(invalid.diagnostics.map(({ code }) => code)).toEqual([
		'E_ARGUMENT',
		'E_ARGUMENT',
		'E_ID',
		'E_TAG',
		'E_TAG',
	])
})

test('accepts digit-leading IDs from the metadata registry and speaker list', () => {
	const input = single(
		'@bg room/2f\n@cg cg-01\n@show 7traveler/2coat/3plain left\n7traveler: 到了。\n@hide 7traveler',
	)
	const result = compileScript(input, {
		...scalarContext,
		speakers: ['7traveler'],
		assets: [
			{ ...context.assets[0], id: 'room/2f' },
			{ ...context.assets[2], id: 'cg-01' },
			{ ...context.assets[3], id: '7traveler/2coat/3plain' },
		],
	})
	expect(result).toMatchObject({ ok: true, diagnostics: [] })
})

test('brings an absent character onstage when the script changes their look', () => {
	const result = compileScript(
		single(
			'@face traveler/coat/sly\n@costume traveler/cloak\n@move left right\n@hide traveler\n@face stranger/sly',
		),
		scalarContext,
	)
	if (!result.ok) throw new Error(JSON.stringify(result.diagnostics))
	expect(result.diagnostics.map(({ code, line }) => [code, line])).toEqual([
		['W_STAGE', 5],
		['W_STAGE', 7],
	])
	expect(result.scenes[0].beats[0].actions[0]).toMatchObject({
		name: 'show',
		args: { asset: 'traveler/coat/smile', slot: 'center' },
		assets: [{ id: 'traveler/coat/smile', slot: 'center' }],
	})
})

test('keeps every referenced picture in the release and plays on when one is missing', () => {
	const sprite = (name: string) => ({
		...context.assets[3],
		id: `${name}/coat/smile`,
		aliases: [],
	})
	const assets = ['a', 'b', 'c', 'd'].map(sprite)
	const script = single(
		'@show a/coat/smile left\n@show b/coat/smile center\n@show c/coat/smile right\n@face d/coat/smile',
	)
	const full = compileScript(script, { ...scalarContext, assets })
	if (!full.ok) throw new Error(JSON.stringify(full.diagnostics))
	// 台上站满，第四个人没上台，但他的图要跟着发布。
	expect(full.scenes[0].beats[0].actions.at(-1)?.assets).toEqual([
		{ id: 'd/coat/smile' },
	])
	const partial = { ...scalarContext, assets: assets.slice(0, 2) }
	expect(compileScript(script, partial).ok).toBe(false)
	const played = compileScript(script, { ...partial, playback: true })
	if (!played.ok) throw new Error(JSON.stringify(played.diagnostics))
	expect(played.scenes[0].beats[0].actions.map((a) => a.args.asset)).toEqual([
		'a/coat/smile',
		'b/coat/smile',
	])
})

test.each(['duration', 'transition'])(
	'round-trips a hide target named %s in the canonical grammar',
	(name) => {
		const original = compileScript(
			single(`@hide duration 1 ${name} fade\n@wait`),
			{
				...scalarContext,
				sceneIds: [storedIds[0]],
			},
		)
		if (!original.ok) throw new Error(JSON.stringify(original.diagnostics))
		const formatted = formatScript(original.scenes.map(({ scene }) => scene))
		expect(formatted).toContain(`@hide ${name} transition fade duration 1\n`)
		const reopened = compileScript(formatted, {
			...scalarContext,
			sceneIds: [storedIds[0]],
		})
		if (!reopened.ok) throw new Error(JSON.stringify(reopened.diagnostics))
		expect(reopened.scenes[0].beats[0].actions[0].args).toEqual({
			target: name,
			duration: 1,
			transition: 'fade',
		})
		expect(formatScript(reopened.scenes.map(({ scene }) => scene))).toBe(
			formatted,
		)
	},
)

test.each([
	'@shake 1.2',
	'@particle rain 1.2',
	'@zoom 0 1.2',
	'@bg room/dusk 1.2',
])(
	'rejects an invalid positional value instead of skipping its parameter: %s',
	(command) => {
		const result = compileScript(single(command), scalarContext)
		expect(result).toMatchObject({
			ok: false,
			diagnostics: [
				expect.objectContaining({ code: 'E_ARGUMENT', line: 3 }),
				...result.diagnostics.slice(1),
			],
		})
	},
)

test('accepts positional strength and permits a named duration without strength', () => {
	const result = compileScript(
		single('@shake 1\n@shake duration 1.2\n@wait'),
		scalarContext,
	)
	if (!result.ok) throw new Error(JSON.stringify(result.diagnostics))
	expect(
		result.scenes[0].beats[0].actions.map(({ args }) => [
			args.strength,
			args.duration,
		]),
	).toEqual([
		[1, 0.3],
		[0.35, 1.2],
	])
})

test('换地点清场：不同地点自动隐去上一场立绘，同地点续场保留', () => {
	const withStreet = {
		...context,
		assets: [
			...context.assets,
			{
				id: 'street/day',
				type: 'location' as const,
				aliases: [],
				path: 'assets/street/day.webp',
				status: 'pending' as const,
			},
		],
	}
	// 同一 location 换 variant：立绘继续留在舞台上
	const samePlace = compileScript(
		'scene 空屋\nsource p0001\n@bg room/dusk\n@show traveler/coat/smile left\ntraveler: 在。\n\nscene 夜晚的空屋\nsource p0002\n@bg room/night\ntraveler: 还在。\n',
		{ ...withStreet, sceneIds: ['aaaabbbb', 'ccccdddd'] },
	)
	if (!samePlace.ok) throw new Error(JSON.stringify(samePlace.diagnostics))
	expect(samePlace.scenes[1].beats[0].actions.map(({ name }) => name)).toEqual([
		'bg',
	])

	// 换到不同 location：紧跟 @bg 注入一条瞬时 hide
	const moved = compileScript(
		'scene 空屋\nsource p0001\n@bg room/dusk\n@show traveler/coat/smile left\ntraveler: 在。\n\nscene 街口\nsource p0002\n@bg street/day\ntraveler: 出门了。\n',
		{ ...withStreet, sceneIds: ['aaaabbbb', 'ccccdddd'] },
	)
	if (!moved.ok) throw new Error(JSON.stringify(moved.diagnostics))
	const actions = moved.scenes[1].beats[0].actions
	expect(actions.map(({ name }) => name)).toEqual(['bg', 'hide'])
	expect(actions[1]).toMatchObject({
		name: 'hide',
		args: { target: 'traveler', transition: 'none', duration: 0 },
		assets: [],
	})
})

test('换地点清场边界：首个 @bg 前的动作保留上一场立绘，显式 @hide 不重复注入，换景后重出场顺序为 bg→hide→show', () => {
	const withStreet = {
		...context,
		assets: [
			...context.assets,
			{
				id: 'street/day',
				type: 'location' as const,
				aliases: [],
				path: 'assets/street/day.webp',
				status: 'pending' as const,
			},
		],
	}

	// 首个 @bg 之前的 @face 仍可引用上一场在场角色，切到新地点后再注入 hide
	const beforeBg = compileScript(
		'scene 空屋\nsource p0001\n@bg room/dusk\n@show traveler/coat/smile left\ntraveler: 在。\n\nscene 离开\nsource p0002\n@face traveler/calm\ntraveler: 我走了。\n@bg street/day\n: 门关上了。\n',
		{ ...withStreet, sceneIds: ['aaaabbbb', 'ccccdddd'] },
	)
	if (!beforeBg.ok) throw new Error(JSON.stringify(beforeBg.diagnostics))
	expect(beforeBg.scenes[1].beats[0].actions.map(({ name }) => name)).toEqual([
		'face',
	])
	expect(beforeBg.scenes[1].beats[1].actions.map(({ name }) => name)).toEqual([
		'bg',
		'hide',
	])

	// 首个 @bg 之前已显式 @hide：不再重复注入 hide
	const explicitHide = compileScript(
		'scene 空屋\nsource p0001\n@bg room/dusk\n@show traveler/coat/smile left\ntraveler: 在。\n\nscene 街口\nsource p0002\n@hide traveler\n@bg street/day\n: 空无一人。\n',
		{ ...withStreet, sceneIds: ['aaaabbbb', 'ccccdddd'] },
	)
	if (!explicitHide.ok)
		throw new Error(JSON.stringify(explicitHide.diagnostics))
	expect(
		explicitHide.scenes[1].beats[0].actions.map(({ name }) => name),
	).toEqual(['hide', 'bg'])

	// 换地点后紧跟 @show 同一角色：顺序为 bg → hide → show，且后续 @face 仍有效
	const reshow = compileScript(
		'scene 空屋\nsource p0001\n@bg room/dusk\n@show traveler/coat/smile left\ntraveler: 在。\n\nscene 街口\nsource p0002\n@bg street/day\n@show traveler/coat/smile right\n@face traveler/calm\ntraveler: 出门了。\n',
		{ ...withStreet, sceneIds: ['aaaabbbb', 'ccccdddd'] },
	)
	if (!reshow.ok) throw new Error(JSON.stringify(reshow.diagnostics))
	expect(reshow.scenes[1].beats[0].actions.map(({ name }) => name)).toEqual([
		'bg',
		'hide',
		'show',
		'face',
	])

	// 换地点后没有重新 @show 就 @face：穿原来的衣服、站原来的位置上台
	const returned = compileScript(
		'scene 空屋\nsource p0001\n@bg room/dusk\n@show traveler/coat/smile left\ntraveler: 在。\n\nscene 街口\nsource p0002\n@bg street/day\n@face traveler/calm\ntraveler: 出门了。\n',
		{ ...withStreet, sceneIds: ['aaaabbbb', 'ccccdddd'] },
	)
	if (!returned.ok) throw new Error(JSON.stringify(returned.diagnostics))
	expect(returned.scenes[1].beats[0].actions.at(-1)).toMatchObject({
		name: 'show',
		assets: [{ id: 'traveler/coat/calm', slot: 'left' }],
	})
})
