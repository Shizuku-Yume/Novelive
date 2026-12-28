import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { projectFiles } from '@novelive/format/model'
import { compileScript } from '@novelive/format/script'
import { assert, expect, it } from 'vitest'
import { directBrief } from '../../../packages/creator/src/crew/workflow/steps/brief'
import {
	collectPendingChapterAssets,
	collectPendingInitialVisualTasks,
} from '../../../packages/creator/src/crew/workflow/steps/helpers'
import {
	adoptFormalAssetCandidate,
	candidateNumbers,
	contentRefForBytes,
	getAssetCandidate,
	listAssetCandidates,
	registerPainterCandidate,
	replaceAssetWithLocalUpload,
} from '../../../packages/creator/src/domain/assets'
import { initialOutfits } from '../../../packages/creator/src/domain/gates'
import type { DomainProject } from '../../../packages/creator/src/domain/project'
import {
	adoptedSamplePrompt,
	adoptedVisuals,
	changeSample,
	illustrateSample,
	openSample,
	runSample,
} from '../../../packages/creator/src/domain/sample'
import type { SampleDrawing } from '../../../packages/creator/src/domain/sample/delivery'
import { playback } from '../../../packages/creator/src/domain/sample/playback'
import {
	excerpt,
	readSampleSource,
} from '../../../packages/creator/src/domain/sample/source'
import { indexImportedSource } from '../../../packages/creator/src/domain/source'
import {
	formatErrorText,
	humanizeError,
} from '../../../packages/ui/src/format/errors'
import { makeProject } from '../../fixtures/crew-decisions'
import { textSse } from '../../fixtures/kernel-sse'
import {
	chapterId,
	picture,
	ref,
	sceneId,
	volumeId,
	workId,
} from '../../fixtures/v8-k6'
import { recorded } from '../../fixtures/writer-runtime'

const selected = ['p0002', 'p0003']
const script =
	'scene 不要把场名当指令\nsource p0002-p0003\n\nlin as 阿凛: 你听见钟声了吗？ #aaaa\n: 雨里传来一声钟响。 #bbbb'
const texts = [
	'门外还藏着一个人。',
	'你听见钟声了吗？',
	'雨里传来一声钟响。',
	'无人回答。',
	'水'.repeat(1601),
]
it('返回时取消、源稿发生变化或无有效台词都不能挤掉先前样片', async () => {
	const dir = await mkdtemp(join(tmpdir(), 'nl-sample-race-'))
	try {
		using project = await makeProject(join(dir, 'book'), workId, 1)
		await replaceSource(project)
		const cache = async () => {
			throw new Error('无关联插图时不应读取素材')
		}
		const open = () => openSample(project, { workId }, undefined, cache)
		const { revision } = await open()
		const input = { workId, chapterId, revision, sourceIds: selected }
		const controller = new AbortController()
		const run = (afterText: string, onReply?: () => void) =>
			runSample(
				project,
				input,
				controller.signal,
				async () => undefined,
				cache,
				async (_chapter, sampleText) => {
					expect(sampleText).toBe(texts.slice(1, 3).join('\n\n'))
					onReply?.()
					return {
						beforeText: afterText,
						afterText,
						diff: '',
						validation: { ok: true, issues: [] },
					}
				},
			)
		const { sampleId } = await run(script)
		await changeSample(
			project,
			{ workId, chapterId, sampleId },
			'adopt',
			undefined,
			controller.signal,
		)
		const chapter = project.store.getChapter(workId, chapterId)
		assert(chapter)
		expect(await adoptedSamplePrompt(project, chapter)).toContain(
			'你听见钟声了吗？',
		)
		await expect(run('scene 空场\nsource p0002-p0003\n')).rejects.toMatchObject(
			{ code: 'invalid_document' },
		)
		await expect(run(script, () => controller.abort())).rejects.toMatchObject({
			name: 'AbortError',
		})
		expect((await open()).latest).toMatchObject({ sampleId, adopted: true })
		const changed = new AbortController()
		await expect(
			runSample(
				project,
				input,
				changed.signal,
				async () => undefined,
				cache,
				async () => {
					project.store.bumpChapterRevision(workId, chapterId)
					return {
						beforeText: script,
						afterText: script,
						diff: '',
						validation: { ok: true, issues: [] },
					}
				},
			),
		).rejects.toMatchObject({ code: 'conflict' })
		expect((await open()).adopted).toBeNull()
		expect(await adoptedSamplePrompt(project, chapter)).toBeUndefined()
	} finally {
		await rm(dir, { recursive: true, force: true })
	}
})
async function replaceSource(project: DomainProject) {
	const doc = projectFiles.chapter(ref)
	const chapter = await project.read(doc)
	const paragraphs = texts.map((text, i) => ({ id: `p000${i + 1}`, text }))
	await project.write(doc, {
		...chapter,
		paragraphIds: paragraphs.map((p) => p.id),
	})
	await project.writeFile(
		projectFiles.chapterText(chapterId),
		`${texts.join('\n\n')}\n`,
	)
	indexImportedSource(project.database, [
		{
			volumeId,
			workId,
			chapters: [{ chapterId, title: chapter.title, paragraphs }],
		},
	])
}

it('原段身份随导入批次变化，试制只接收连续、有效、限长的选段；拒绝缺段、空场和非法演出', async () => {
	const dir = await mkdtemp(join(tmpdir(), 'nl-sample-'))
	try {
		using project = await makeProject(join(dir, 'book'), workId, 1)
		await replaceSource(project)
		const source = await readSampleSource(project, workId, chapterId)
		assert(source)
		expect(excerpt(source, selected)).toBe(texts.slice(1, 3).join('\n\n'))
		for (const ids of [
			['p0001', 'p0003'],
			['p0003', 'p0002'],
			['p0001', 'p0001'],
			['p0005'],
			['p0010'],
			[],
		])
			expect(excerpt(source, ids)).toBeUndefined()
		for (const invalid of [
			'scene 测试\nsource p0002-p0002\n\n: 只有开头。',
			'scene 测试\nsource p0002-p0003\n\n@wait 1',
			'没有剧本',
			`${script}\n@bg 不存在`,
		])
			expect(await playback(project, source, invalid, selected)).toBeUndefined()
		const player = await playback(project, source, script, selected)
		assert(player)
		expect(player.speakerNames.lin).toBe('阿凛')
		expect(player.chapter.paragraphIds).toEqual(selected)
		const compiled = compileScript(player.script, {
			paragraphIds: player.chapter.paragraphIds,
			sceneIds: player.chapter.sceneIds,
			assets: player.registry.entries,
			speakers: player.speakers,
			customMarks: Object.keys(player.customMarks),
		})
		assert(compiled.ok)
		expect(
			compiled.scenes[0].beats.filter((b) => b.line?.type === 'text'),
		).toHaveLength(2)
		await replaceSource(project)
		expect(
			(await readSampleSource(project, workId, chapterId))?.revision,
		).not.toBe(source.revision)
		await project.writeFile(
			projectFiles.chapterText(chapterId),
			'文件已经改变\n',
		)
		expect(await readSampleSource(project, workId, chapterId)).toBeUndefined()
	} finally {
		await rm(dir, { recursive: true, force: true })
	}
})

it.each([
	[
		'Unknown model: offline-text-5.6',
		/找不到所选模型.*Unknown model: offline-text-5\.6.*核对模型 ID/,
	],
	[
		'Unsupported parameter: temperature',
		/不支持.*Unsupported parameter: temperature.*模型选项/,
	],
	['relay: upstream-400', /拒绝了请求.*relay: upstream-400.*核对模型 ID/],
	[
		'Route not found',
		/拒绝了请求.*Route not found.*接口地址/,
		'not_found_error',
	],
	[
		'Unknown model: demo; access_token=opaque123',
		/找不到所选模型.*Unknown model: demo/,
	],
	['Bad input; client_secret=opaque456', /拒绝了请求.*Bad input/],
	[
		'Bad input https://user:private@fake.test/?token=private',
		/Bad input.*核对模型 ID/,
	],
	['Bad input Authorization: Bearer private', /Bad input.*核对模型 ID/],
	['Bad input offline-only sk-private', /Bad input.*核对模型 ID/],
	['Bad input {"prompt":"private"}', /Bad input.*核对模型 ID/],
	['Bad input prompt: private', /Bad input.*核对模型 ID/],
	['Bad input key=private', /Bad input.*核对模型 ID/],
	['Bad input\n    at private (/tmp/private)', /Bad input.*核对模型 ID/],
	['Unsupported parameter: private', /不支持.*模型选项/],
	['', /拒绝了请求（HTTP 400）。 请在模型设置/],
])('样片显示模型服务拒绝的原因：%s', (message, expected, type?: string) =>
	recorded(
		async ({ call, project, events }) => {
			await replaceSource(project)
			const { revision } = await call('sample.open', { workId })
			const error = await call('sample.run', {
				actionId: 'failed-sample',
				workId,
				chapterId,
				sourceIds: selected,
				revision,
			}).catch((failure: unknown) => failure)
			expect(events.filter((e) => e.type === 'action.progress')).toMatchObject([
				{ payload: { phase: 'preparing', done: false } },
				{ payload: { phase: 'preparing', done: true } },
			])
			const notice = formatErrorText(humanizeError(error))
			expect(notice).toMatch(expected)
			const sensitive =
				/private|offline-only|https|fake\.test|Bearer|opaque|access_token|client_secret/
			expect(JSON.stringify(error)).not.toMatch(sensitive)
			expect(notice).not.toMatch(sensitive)
			if (type === 'not_found_error')
				expect(notice).not.toMatch(/找不到所选模型/)
			if (!message) expect(notice).not.toMatch(/服务返回|不支持|找不到/)
		},
		() =>
			message
				? Response.json(
						{ error: { message, type, request: 'private' } },
						{ status: 400 },
					)
				: new Response(null, { status: 400 }),
	),
)

it('真实编剧只收选段，取消不留稿；重开、采用、替换、撤销均不改正式剧本或发布状态', () =>
	recorded(
		async ({ call, project, requests, events, mode }) => {
			await replaceSource(project)
			const file = projectFiles.scene(ref, sceneId)
			const original = await project.readFile(file)
			const chapter = project.store.getChapter(workId, chapterId)
			assert(chapter)
			const opened = await call('sample.open', { workId })
			expect(opened.paragraphs[4].eligible).toBe(false)
			const input = {
				workId,
				chapterId,
				sourceIds: selected,
				revision: opened.revision,
				actionId: 'first-sample',
			}
			await expect(
				call('sample.run', { ...input, sourceIds: ['p0001', 'p0003'] }),
			).rejects.toBeDefined()
			await expect(
				call('sample.run', input, AbortSignal.abort()),
			).rejects.toBeDefined()
			expect((await call('sample.open', { workId })).latest).toBeNull()
			const progress = () =>
				events.flatMap((e) => (e.type === 'action.progress' ? [e.payload] : []))
			expect(progress()).toEqual([])
			if (mode === 'record') expect(requests).toHaveLength(0)
			const result = await call('sample.run', input)
			if (mode === 'record') expect(requests).toHaveLength(2)
			const run = { workId, actionId: input.actionId, kind: 'sample' }
			expect(progress()).toMatchObject([
				{ ...run, phase: 'preparing', turns: 0, tokens: 0, done: false },
				{ ...run, phase: 'writing', turns: 1, tokens: 27, done: false },
				{ ...run, phase: 'writing', turns: 2, tokens: 54, done: true },
			])
			expect(JSON.stringify(requests[1].body.messages)).toContain('无疑点')
			expect(result.usage).toEqual({ inputTokens: 40, outputTokens: 14 })
			expect(result.playback.chapter.paragraphIds).toEqual(selected)
			expect(result.playback.speakerNames.lin).toBe('阿凛')
			for (const { body, path } of requests) {
				expect(path).not.toContain('/images/')
				expect(body.tools ?? []).toEqual([])
				const prompt = JSON.stringify(body.messages)
				expect(prompt).toContain('p0002: 你听见钟声了吗？')
				expect(prompt).toContain('p0003: 雨里传来一声钟响。')
				expect(prompt).not.toMatch(/门外还藏着一个人|无人回答|水水水/)
			}
			expect(await adoptedSamplePrompt(project, chapter)).toBeUndefined()
			const id = { workId, chapterId, sampleId: result.sampleId }
			await call('sample.adopt', id)
			expect((await call('sample.open', { workId })).latest).toMatchObject({
				sampleId: id.sampleId,
				adopted: true,
			})
			const prompt = await adoptedSamplePrompt(project, chapter)
			expect(prompt).toContain('你听见钟声了吗？')
			expect(prompt).not.toContain('不要把场名当指令')
			expect(
				await adoptedSamplePrompt(project, chapter, { language: 'fr' }),
			).toBeUndefined()
			const next = await call('sample.run', { ...input, actionId: 'second' })
			expect(progress().at(-1)).toMatchObject({
				actionId: 'second',
				done: true,
			})
			expect((await call('sample.open', { workId })).adopted?.sampleId).toBe(
				id.sampleId,
			)
			await call('sample.discard', {
				workId,
				chapterId,
				sampleId: next.sampleId,
			})
			await expect(
				call('sample.adopt', { workId, chapterId, sampleId: next.sampleId }),
			).rejects.toBeDefined()
			expect((await call('sample.open', { workId })).latest?.sampleId).toBe(
				id.sampleId,
			)
			await call('sample.discard', id)
			expect(await adoptedSamplePrompt(project, chapter)).toBeUndefined()
			expect(await project.readFile(file)).toEqual(original)
			expect(project.store.getChapter(workId, chapterId)).toEqual(chapter)
			expect(requests).toHaveLength(4)
		},
		(request) =>
			textSse(
				JSON.stringify(request.body.messages[0]).includes('Writer notes')
					? '无疑点'
					: script,
			),
	))

it('图量：丢弃配图样片仍计实际返回，不能抵扣未开始的正式定调', () =>
	recorded(
		async ({ call }) => {
			await call('workflow.update', {
				workId,
				scopeKind: 'work',
				steps: [
					{
						stepId: 'chapter_paint',
						role: 'painter',
						gate: 'auto',
						enabled: false,
					},
				],
			})
			const initial = await call('crew.pictureForecast', { workId })
			expect(initial.min).toBeGreaterThan(0)
			const { revision } = await call('sample.open', { workId })
			const { sampleId } = await call('sample.run', {
				workId,
				chapterId,
				revision,
				sourceIds: ['p0001'],
			})
			const id = { workId, chapterId, sampleId }
			const { art } = await call('sample.planArt', id)
			assert(art)
			await call('sample.drawArt', {
				...id,
				revision: art.revision,
				assetIds: [art.targets[0].assetId],
				imageRequests: 1,
			})
			await call('sample.discard', id)
			expect(await call('crew.pictureForecast', { workId })).toMatchObject({
				drawn: 1,
				min: initial.min + 1,
				max: initial.max + 1,
				initial: initial.initial,
			})
		},
		async (request) =>
			request.path.includes('/images/')
				? Response.json({
						data: [{ b64_json: (await picture('#9988cc')).toString('base64') }],
					})
				: textSse(
						JSON.stringify(request.body.messages[0]).includes('Writer notes')
							? '笔记 p0001：雨。'
							: 'scene 庭院\nsource p0001\n\n: 雨声。 #aaaa',
					),
	))

it('单图确认不发文字请求，孤立候选可回看；采用后正式登记同一内容并交给导演，制作不再出图', () =>
	recorded(
		async ({ call, project, requests, events, mode }) => {
			await replaceSource(project)
			const { revision } = await call('sample.open', { workId })
			const { sampleId } = await call('sample.run', {
				workId,
				chapterId,
				revision,
				sourceIds: selected,
			})
			const id = { workId, chapterId, sampleId }
			const { art } = await call('sample.planArt', id)
			assert(art)
			expect(art).toMatchObject({
				textTurns: 0,
				imageRequests: 2,
				painter: { model: { id: 'offline-image' } },
			})
			expect(art.targets.map((t) => t.name)).toEqual([
				'不要把场名当指令',
				'阿凛',
			])
			const assetId = art.targets[0].assetId
			const confirm = {
				...id,
				revision: art.revision,
				assetIds: [assetId],
				imageRequests: 1,
			}
			await expect(
				call('sample.drawArt', { ...confirm, imageRequests: 2 }),
			).rejects.toBeDefined()
			await expect(
				call('sample.drawArt', { ...confirm, assetIds: ['elsewhere/day'] }),
			).rejects.toBeDefined()
			await expect(
				call('sample.drawArt', confirm, AbortSignal.abort()),
			).rejects.toBeDefined()
			if (mode === 'record') expect(requests).toHaveLength(2)
			const partial = await call('sample.drawArt', confirm)
			assert(partial.art)
			expect(partial.art.targets[0]).toMatchObject({
				status: 'ready',
				drawn: true,
				cachePath: expect.any(String),
			})
			expect(partial.playback.script).toContain(`@bg ${assetId}`)
			expect(partial.art.imageRequests).toBe(1)
			expect(project.store.getAsset(workId, assetId)).toBeFalsy()
			expect(listAssetCandidates(project, workId, assetId)).toEqual([])
			const path = partial.playback.registry.entries[0].path
			const bytes = await project.readFile(path)
			const reopened = await call('sample.open', { workId })
			expect(reopened.latest?.art?.revision).toBe(partial.art.revision)
			await expect(call('sample.drawArt', confirm)).rejects.toBeDefined()
			await expect(
				call('sample.adopt', { ...id, artRevision: art.revision }),
			).rejects.toBeDefined()
			await call('sample.adopt', { ...id, artRevision: partial.art.revision })
			const formal = project.store.getAsset(workId, assetId)
			assert(formal?.currentContent)
			expect(formal.currentContent.contentId).toBe(
				contentRefForBytes(path, bytes).contentId,
			)
			expect(await project.readFile(formal.filePath)).toEqual(bytes)
			expect(listAssetCandidates(project, workId, assetId)[0].state).toBe(
				'adopted',
			)
			expect(project.store.getAsset(workId, art.targets[1].assetId)).toBeFalsy()
			expect(
				events.some(
					(e) => e.type === 'asset.changed' && e.payload.assetId === assetId,
				),
			).toBe(true)
			expect(await directBrief(project, ref)).toContain(assetId)
			const chapter = project.store.getChapter(workId, chapterId)
			assert(chapter)
			expect(
				await collectPendingChapterAssets(project, workId, chapter, true),
			).toEqual([])
			expect(
				(await call('sample.open', { workId })).latest?.art?.targets[0],
			).toMatchObject({ status: 'ready', drawn: false })
			expect(
				project.database
					.prepare(
						`SELECT r.state,u.image_count FROM model_request r JOIN usage u USING(request_key) WHERE u.origin='sample' AND u.kind='image'`,
					)
					.all(),
			).toEqual([{ state: 'delivered', image_count: 1 }])
			expect(requests.filter((r) => r.path.includes('/images/'))).toHaveLength(
				1,
			)
		},
		async (request) =>
			request.path.includes('/images/')
				? Response.json({
						data: [{ b64_json: (await picture('#9988cc')).toString('base64') }],
					})
				: textSse(
						JSON.stringify(request.body.messages[0]).includes('Writer notes')
							? '笔记 p0002：雨声。'
							: script,
					),
	))

it('正式候选的分组、翻页、计数与所有决定均隔离未采用的样片；采用后可作为历史候选查看', () =>
	recorded(
		async ({ call, project, requests }) => {
			const { revision } = await call('sample.open', { workId })
			const { sampleId } = await call('sample.run', {
				workId,
				chapterId,
				revision,
				sourceIds: ['p0001'],
			})
			const id = { workId, chapterId, sampleId }
			const initial = await call('sample.planArt', id)
			assert(initial.art)
			const assetId = initial.art.targets[0].assetId
			const asset = { workId, assetId }
			const first = await registerPainterCandidate(project, {
				...asset,
				volumeId,
				kind: 'location',
				imageData: await picture('#559966'),
			})
			const { art } = await call('sample.planArt', id)
			assert(art)
			const paid = await call('sample.drawArt', {
				...id,
				revision: art.revision,
				assetIds: [assetId],
				imageRequests: 1,
			})
			assert(paid.art)
			const hidden = project.database
				.prepare(
					`SELECT candidate_id,group_id FROM asset_candidate WHERE work_id=? AND asset_id=? AND candidate_id<>?`,
				)
				.get(workId, assetId, first.candidate.candidateId)
			assert(hidden)
			const candidateId = String(hidden.candidate_id)
			const groupId = String(hidden.group_id)
			expect(getAssetCandidate(project, candidateId)).toBeUndefined()
			expect(candidateNumbers(project, workId, assetId).has(candidateId)).toBe(
				false,
			)
			expect(
				(await call('bibleAssets.list', { workId, domain: 'assets' })).assets,
			).toMatchObject([{ assetId, pendingCount: 1 }])
			expect(
				await call('bibleAssets.get', { ...asset, limit: 1 }),
			).toMatchObject({
				candidateGroupIds: [first.candidate.groupId],
				nextCursor: null,
			})
			await expect(
				call('bibleAssets.candidateGroup', { workId, groupId }),
			).rejects.toBeDefined()
			await expect(
				call('bibleAssets.candidates', { ...asset, groupId }),
			).rejects.toBeDefined()
			await expect(
				call('bibleAssets.rejectCandidate', { ...asset, candidateId }),
			).rejects.toBeDefined()
			await expect(
				call('bibleAssets.abandonCandidate', { ...asset, groupId }),
			).rejects.toBeDefined()
			await expect(
				call('bibleAssets.adoptCandidate', {
					...asset,
					candidateId,
					targetRevision: first.asset.revision,
				}),
			).rejects.toBeDefined()
			const restored = await call('sample.open', { workId })
			expect(restored.latest?.art?.targets[0]).toMatchObject({
				drawn: true,
				status: 'ready',
			})
			await call('sample.adopt', { ...id, artRevision: paid.art.revision })
			expect(
				(await call('bibleAssets.candidates', { ...asset, groupId }))
					.candidates,
			).toMatchObject([{ candidateId, state: 'adopted' }])
			expect(requests.filter((r) => r.path.includes('/images/'))).toHaveLength(
				1,
			)
		},
		async (request) =>
			request.path.includes('/images/')
				? Response.json({
						data: [{ b64_json: (await picture('#712350')).toString('base64') }],
					})
				: textSse(
						JSON.stringify(request.body.messages[0]).includes('Writer notes')
							? '笔记 p0001：雨。'
							: 'scene 庭院\nsource p0001\n\n: 雨声。 #aaaa',
					),
	))

it('取消保留在途回图，单项失败可补画，断线未知不重发；换段、造型、画风须重新确认', async () => {
	const dir = await mkdtemp(join(tmpdir(), 'nl-sample-art-'))
	try {
		using project = await makeProject(join(dir, 'book'), workId, 1)
		await replaceSource(project)
		const cache = async (path: string) => path
		const defaults = async () => undefined
		const signal = new AbortController().signal
		const open = () => openSample(project, { workId }, undefined, cache)
		const { revision } = await open()
		const scope = { level: 'work' as const, workId, volumeId }
		await project.write(projectFiles.character(scope, 'lin'), {
			formatVersion: 1,
			entries: [
				{ id: 'lin', name: '林凛', aliases: ['阿凛'], status: 'confirmed' },
			],
		})
		await project.write(projectFiles.character(scope, 'patient'), {
			formatVersion: 1,
			entries: [
				{
					id: 'patient',
					name: '病人',
					aliases: [],
					status: 'confirmed',
					costumes: [{ id: 'wrap', description: '旧毯', eventOnly: true }],
				},
			],
		})
		const afterText =
			script.replace('lin as', 'visitor as') +
			'\npatient as 病人: 是谁？ #ffff' +
			'\nmei as 梅: 是。 #cccc\nli as 李: 真的？ #dddd\nvisitor as 阿凛: 嗯。 #eeee'
		const run = () =>
			runSample(
				project,
				{ workId, chapterId, revision, sourceIds: selected },
				signal,
				defaults,
				cache,
				async () => ({
					beforeText: '',
					afterText,
					diff: '',
					validation: { ok: true, issues: [] },
				}),
			)
		const id = { workId, chapterId, sampleId: (await run()).sampleId }
		const planned = await illustrateSample(project, id, signal, defaults, cache)
		assert(planned.art)
		expect(planned.art.targets.map((t) => t.name)).toEqual([
			'不要把场名当指令',
			'林凛',
			'梅',
		])
		const assetIds = planned.art.targets.map((t) => t.assetId)
		const [bg, lin, mei] = assetIds
		const bytes = await picture('#d4e3a1')
		const sent: string[] = []
		const stop = new AbortController()
		const drawing: SampleDrawing = {
			inPool: (_, run) => run(),
			async draw(plan, subject, receipt) {
				sent.push(subject.assetId)
				receipt.onDispatch()
				if (subject.assetId === bg) stop.abort()
				if (subject.assetId === mei) throw new Error('断线')
				if (subject.assetId === lin && sent.length === 2) {
					receipt.onRefusal()
					throw new Error('拒绝')
				}
				expect(plan.text).toBe(texts.slice(1, 3).join('\n\n'))
				return bytes
			},
		}
		const draw = (revision: string, ids: string[], s = signal) =>
			illustrateSample(
				project,
				{ ...id, revision, assetIds: ids, imageRequests: ids.length },
				s,
				defaults,
				cache,
				drawing,
			)
		await expect(
			draw(planned.art.revision, assetIds, stop.signal),
		).rejects.toMatchObject({ name: 'AbortError' })
		expect(sent).toEqual([bg])
		const partial = (await open()).latest?.art
		assert(partial)
		expect(partial.targets.map((t) => t.status)).toEqual([
			'ready',
			'missing',
			'missing',
		])
		const { art: failed } = await draw(partial.revision, [lin, mei])
		assert(failed)
		expect(failed.targets.map((t) => t.status)).toEqual([
			'ready',
			'failed',
			'unknown',
		])
		await expect(draw(failed.revision, [mei])).rejects.toMatchObject({
			code: 'conflict',
		})
		const success = await draw(failed.revision, [lin])
		assert(success.art)
		expect(sent).toEqual([bg, lin, mei, lin])
		expect(success.playback.script).toContain(
			'@show lin/default/neutral center',
		)
		expect(success.playback.registry.entries.map((e) => e.id)).toContain(lin)
		await changeSample(
			project,
			{ ...id, artRevision: success.art.revision },
			'adopt',
			undefined,
			signal,
		)
		expect(collectPendingInitialVisualTasks(project, workId, true)).toEqual([])
		expect(project.store.getAsset(workId, lin)?.status).toBe('drawn')
		expect(project.store.getAsset(workId, mei)).toBeFalsy()
		expect(
			(await adoptedVisuals(project, workId))?.items.map(
				(item) => item.assetId,
			),
		).toEqual([bg, lin])
		const next = await run()
		const nextId = { ...id, sampleId: next.sampleId }
		const again = await illustrateSample(
			project,
			nextId,
			signal,
			defaults,
			cache,
		)
		assert(again.art)
		expect(again.art.targets.map((t) => t.status)).toEqual([
			'ready',
			'ready',
			'unknown',
		])
		const original = project.store.getAsset(workId, lin)
		assert(original)
		const candidate = await registerPainterCandidate(project, {
			workId,
			volumeId,
			assetId: lin,
			kind: 'character',
			imageData: await picture('#841941'),
		})
		const renewed = await adoptFormalAssetCandidate(project, {
			workId,
			volumeId,
			assetId: lin,
			candidateId: candidate.candidate.candidateId,
			targetRevision: original.revision,
			metadata: original.metadata,
		})
		expect(renewed.asset.metadata).toMatchObject({
			characterId: 'lin',
			outfitId: 'default',
		})
		expect(renewed.asset.metadata.sampleLook).toBeUndefined()
		await project.write(projectFiles.character(scope, 'lin'), {
			formatVersion: 1,
			entries: [
				{
					id: 'lin',
					name: '林凛',
					aliases: ['阿凛'],
					status: 'confirmed',
					major: true,
					firstSeenChapter: chapterId,
					costumes: [
						{ id: 'coat', description: '新外衣' },
						{ id: 'wrap', description: '裹被', eventOnly: true },
					],
				},
			],
		})
		expect(initialOutfits(project, workId).missing).toMatchObject([
			{ characterId: 'lin', outfitId: 'coat' },
		])
		const changed = (await open()).latest?.art
		assert(changed)
		expect(changed.targets[1]).toMatchObject({
			status: 'changed',
			assetId: 'lin/coat/neutral',
		})
		const retry = {
			...nextId,
			revision: changed.revision,
			assetIds: [changed.targets[1].assetId],
			imageRequests: 1,
		}
		await project.write(projectFiles.style(scope), {
			formatVersion: 1,
			entries: [{ id: 'ink', status: 'confirmed', description: '水墨' }],
		})
		await expect(
			illustrateSample(project, retry, signal, defaults, cache, drawing),
		).rejects.toMatchObject({ code: 'conflict' })
		expect((await open()).latest?.art?.targets[0].status).toBe('changed')
		const background = project.store.getAsset(workId, bg)
		assert(background)
		await replaceAssetWithLocalUpload(project, {
			workId,
			volumeId,
			assetId: bg,
			kind: 'location',
			targetRevision: background.revision,
			imageData: await picture('#3d4871'),
		})
		expect((await open()).latest?.art?.targets[0]).toMatchObject({
			status: 'ready',
			drawn: false,
		})
		await replaceSource(project)
		await expect(
			illustrateSample(project, nextId, signal, defaults, cache),
		).rejects.toMatchObject({ code: 'conflict' })
		expect(await adoptedVisuals(project, workId)).toBeUndefined()
		expect(sent).toEqual([bg, lin, mei, lin])
	} finally {
		await rm(dir, { recursive: true, force: true })
	}
})
it('从配图样片开始制作：资料员收到已采用的编号，正式流程不重复请求同一张图', () =>
	recorded(
		async ({ call, configure, start, project, requests }) => {
			await configure({ paint: true })
			const { revision } = await call('sample.open', { workId })
			const { sampleId } = await call('sample.run', {
				workId,
				chapterId,
				revision,
				sourceIds: ['p0001'],
			})
			const id = { workId, chapterId, sampleId }
			const { art } = await call('sample.planArt', id)
			assert(art)
			const assetId = art.targets[0].assetId
			const result = await call('sample.drawArt', {
				...id,
				revision: art.revision,
				assetIds: [assetId],
				imageRequests: 1,
			})
			await call('sample.adopt', { ...id, artRevision: result.art?.revision })
			const before = project.store.getAsset(workId, assetId)?.currentContent
			assert(before)
			expect(await start()).toMatchObject({ state: 'done' })
			const setup = requests.find((r) =>
				JSON.stringify(r.body.messages).includes('Archivist'),
			)
			expect(JSON.stringify(setup?.body.messages)).toContain(assetId)
			expect(requests.filter((r) => r.path.includes('/images/'))).toHaveLength(
				1,
			)
			expect(project.store.getAsset(workId, assetId)?.currentContent).toEqual(
				before,
			)
		},
		async (request) => {
			if (request.path.includes('/images/'))
				return Response.json({
					data: [{ b64_json: (await picture('#96b3d2')).toString('base64') }],
				})
			const system = JSON.stringify(request.body.messages[0])
			if (system.includes('Writer notes')) return textSse('笔记 p0001：下雨。')
			if (system.includes('Archivist')) return textSse('核对完毕。')
			return textSse('scene 雨夜\nsource p0001-p0001\n\n: 雨声。 #aaaa')
		},
	))

it('采用样片后，整章落笔能看到选段措辞，而不是把样片直接当作正式章', () =>
	recorded(
		async ({ call, configure, start, requests, project, events }) => {
			await configure()
			const { revision } = await call('sample.open', { workId })
			const { sampleId } = await call('sample.run', {
				workId,
				chapterId,
				revision,
				sourceIds: ['p0001'],
			})
			await call('sample.adopt', { workId, chapterId, sampleId })
			expect(await start()).toMatchObject({ state: 'done' })
			expect(events.some((e) => e.type === 'action.progress')).toBe(false)
			const notes = requests
				.map(({ body }) => JSON.stringify(body.messages))
				.filter((text) => text.includes('Writer notes'))
			expect(notes).toHaveLength(2)
			expect(notes[0]).toContain('无疑点')
			expect(notes[0]).not.toContain('查阅本章原文')
			expect(notes[1]).not.toContain('无疑点')
			expect(notes[1]).toContain('伏笔和跨章呼应')
			const writing = requests.filter(({ body }) =>
				JSON.stringify(body.messages[0]).includes('# 编剧（Writer）'),
			)
			expect(JSON.stringify(writing.at(-1)?.body.messages)).toContain(
				'试写的雨声',
			)
			expect(
				(await project.readFile(projectFiles.scene(ref, sceneId))).toString(),
			).toContain('正式的雨声')
		},
		(request, index) => {
			const system = JSON.stringify(request.body.messages[0])
			if (system.includes('Writer notes')) return textSse('笔记 p0001：下雨。')
			if (system.includes('Archivist')) return textSse('核对完毕。')
			return textSse(
				`scene 雨夜\nsource p0001-p0001\n\n: ${index === 2 ? '试写' : '正式'}的雨声。 #aaaa`,
			)
		},
	))

it('移除已采用样片所需的自定义标记，回看和整章写作都不再使用旧稿', () =>
	recorded(
		async ({ call, project }) => {
			const marks = async (
				customMarks: Record<string, { css: string; perChar: boolean }>,
			) => {
				const { revision } = await call('workSettings.get', { workId })
				await call('workSettings.save', {
					workId,
					revision,
					patch: { customMarks },
				})
			}
			await marks({ echo: { css: 'color:#ffa;', perChar: true } })
			const { revision } = await call('sample.open', { workId })
			const { sampleId } = await call('sample.run', {
				workId,
				chapterId,
				revision,
				sourceIds: ['p0001'],
			})
			await call('sample.adopt', { workId, chapterId, sampleId })
			const chapter = project.store.getChapter(workId, chapterId)
			assert(chapter)
			expect(await adoptedSamplePrompt(project, chapter)).toContain('雨声')
			await marks({})
			expect(await call('sample.open', { workId })).toMatchObject({
				latest: null,
				adopted: null,
			})
			expect(await adoptedSamplePrompt(project, chapter)).toBeUndefined()
		},
		(r) =>
			textSse(
				JSON.stringify(r.body.messages[0]).includes('Writer notes')
					? '笔记 p0001：雨。'
					: 'scene 夜雨\nsource p0001-p0001\n\n: {echo}雨声{/echo}。 #aaaa',
			),
	))

it('原文同字同段号重新导入仍不可套用旧稿，失效样片不能追认', () =>
	recorded(async ({ call, project }) => {
		const chapter = project.store.getChapter(workId, chapterId)
		assert(chapter)
		const { revision } = await call('sample.open', { workId })
		const input = { workId, chapterId, revision, sourceIds: ['p0001'] }
		const { sampleId } = await call('sample.run', input)
		const id = { workId, chapterId, sampleId }
		await call('sample.adopt', id)
		expect(await adoptedSamplePrompt(project, chapter)).toContain(
			'雨中，雨声。',
		)
		indexImportedSource(project.database, [
			{
				volumeId,
				workId,
				chapters: [
					{
						chapterId,
						title: chapter.title,
						paragraphs: [{ id: 'p0001', text: '灯下，雨声渐远。' }],
					},
				],
			},
		])
		expect(await adoptedSamplePrompt(project, chapter)).toBeUndefined()
		await expect(call('sample.adopt', id)).rejects.toBeDefined()
		await expect(call('sample.run', input)).rejects.toBeDefined()
		expect(await call('sample.open', { workId })).toMatchObject({
			latest: null,
			adopted: null,
		})
	}))
