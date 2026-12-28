import { createHash } from 'node:crypto'
import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { formatVersion, projectFiles } from '@novelive/format/model'
import { compileScript } from '@novelive/format/script'
import sharp from 'sharp'
import { assert, expect, it } from 'vitest'
import { createCreatorRuntime } from '../../../packages/creator/src/app/host'
import type {
	Command,
	CommandInput,
	CommandOutput,
	CreatorFrame,
} from '../../../packages/creator/src/contract'
import {
	type DomainProject,
	getAttempt,
	listAssetCandidates,
	registerPainterCandidate,
} from '../../../packages/creator/src/domain'
import {
	publishChapter,
	snapshot,
} from '../../../packages/creator/src/domain/publication'
import { previewExport } from '../../../packages/creator/src/share/project'
import {
	bindDecision,
	makeProject,
	replayScenario,
} from '../../fixtures/crew-decisions'
import { kernelSse } from '../../fixtures/kernel-sse'
import { tempdir } from '../../fixtures/tempdir'
import { createTestCipher } from '../../fixtures/test-cipher'
import {
	adoptStyledCharacter,
	artTransport,
	assistant,
	chapterId,
	failure,
	inspect,
	pending,
	picture,
	plan,
	ref,
	requireFormalWrite,
	scene,
	sceneId,
	start,
	upload,
	volumeId,
	workId,
} from '../../fixtures/v8-k6'

const target = { workId, chapterId }
const second = { workId, chapterId: 'ch-2' }
async function host(p: DomainProject) {
	const dataDir = join(p.root, '..', 'stage')
	await mkdir(join(dataDir, 'projects'), { recursive: true })
	await writeFile(join(dataDir, 'projects', workId), p.root)
	await p.writeFile(projectFiles.chapterText(chapterId), '石桥上有一盏灯。')
	const frames: CreatorFrame[] = []
	const runtime = createCreatorRuntime({
		dataDir,
		generation: 1,
		cipher: createTestCipher(),
		keychainAvailable: true,
		onEvent: (f) => frames.push(f),
	})
	const call = <K extends Command>(name: K, input: CommandInput<K>) =>
		runtime.registry.run(name, input, new AbortController().signal) as Promise<
			CommandOutput<K>
		>
	const player = (selection = target) =>
		call('production.playerChapter', selection)
	const changed = () =>
		frames.flatMap((f) =>
			f.type === 'event' && f.envelope.event.type === 'chapter.changed'
				? [f.envelope.event.payload]
				: [],
		)
	return {
		runtime,
		player,
		call,
		changed,
		async [Symbol.asyncDispose]() {
			await runtime.shutdown()
		},
	}
}
function compile(result: CommandOutput<'production.playerChapter'>) {
	const { script, chapter, registry, speakers, customMarks } = result
	const compiled = compileScript(script, {
		paragraphIds: chapter.paragraphIds,
		sceneIds: chapter.sceneIds,
		assets: registry.entries,
		speakers,
		customMarks: Object.keys(customMarks),
	})
	expect(compiled.ok, JSON.stringify(compiled.diagnostics)).toBe(true)
}

it('绘制关闭：发布失败后只续发，待绘背景与立绘只在可玩快照占位，正式采用后逐张更新', async () => {
	await replayScenario(async (h, p) => {
		const place = 'bridge/day'
		const role = 'rin/coat/neutral'
		const scope = { level: 'work', volumeId, workId } as const
		await p.write(projectFiles.character(scope, 'rin'), {
			formatVersion,
			entries: [{ id: 'rin', name: '凛', aliases: [], status: 'confirmed' }],
		})
		await scene(p, `@bg ${place}\n@show ${role} left\nrin: 灯下。 #1111`)
		await scene(p, `@bg ${place}\n: 石桥。 #2222`, second.chapterId)
		await plan(h, p, { paint: false })
		await start(h)
		expect(await h.call('workflow.publication', target)).toMatchObject({
			playable: false,
			missingRefs: [place, role],
		})
		const original = ([place, role] as const).map((assetId) =>
			p.store.upsertAsset({
				workId,
				assetId,
				kind: assetId === place ? 'location' : 'character',
				scopeId: workId,
				scopeLevel: 'work',
				status: 'pending',
				filePath: `volumes/${volumeId}/works/${workId}/assets/${assetId}.webp`,
				metadata: { planned: true, chapterId },
			}),
		)
		const requests = h.requests.length
		const before = p.database.prepare(
			"SELECT step_id,execution_id FROM workflow_step_state WHERE scope_id=? AND step_id IN ('chapter_write','chapter_direct') ORDER BY step_id",
		)
		const delivered = before.all(chapterId)
		const deliveredSecond = before.all(second.chapterId)
		await h.restart()
		const bulletins = p.database.prepare(
			"SELECT count(*) AS n FROM usage WHERE origin='bulletin'",
		)
		const initial = bulletins.get()
		await h.call('workflow.chapter.retry', target)
		await h.idle()
		expect((await h.call('workflow.publication', target)).playable).toBe(true)
		expect((await h.call('workflow.publication', second)).playable).toBe(false)
		await h.call('crew.resume', { workId, retryFailed: true })
		await h.idle()
		// 制片等同一轮消息到齐后才调模型，普通流程请求列表不包含播报。
		await delay(600)
		expect(bulletins.get()).toEqual(initial)
		expect(h.requests).toHaveLength(requests)
		expect(before.all(second.chapterId)).toEqual(deliveredSecond)
		expect(
			h.events.flatMap((e) =>
				e.type === 'chapter.changed' && e.payload.reason === 'republish'
					? [e.payload.chapterId]
					: [],
			),
		).toEqual([chapterId, second.chapterId])
		expect(before.all(chapterId)).toEqual(delivered)
		for (const asset of original) {
			expect(p.store.getAsset(workId, asset.assetId)).toEqual(asset)
			expect(await p.exists(asset.filePath)).toBe(false)
		}
		const current = await h.call('workflow.publication', target)
		expect(current).toMatchObject({
			playable: true,
			placeholderIds: [place, role],
			missingRefs: [],
		})
		await using viewer = await host(p)
		const stage = await viewer.player()
		expect(stage.publication).toEqual(current)
		expect(stage.script).toContain('灯下。')
		compile(stage)
		const frozen = snapshot(p.database, workId, chapterId)
		assert(frozen)
		expect(frozen.assets.map((entry) => entry.id)).toEqual([place, role])
		for (const entry of frozen.assets) {
			expect(entry.status).toBe('placeholder')
			expect(
				await sharp(await p.readFile(entry.path)).metadata(),
			).toMatchObject({ format: 'webp' })
		}
		const preview = () => previewExport({ projectRoot: p.root, scope })
		expect(
			(await preview()).volumes[0].works[0].chapters.map(
				(c) => c.placeholderIds,
			),
		).toEqual([[place, role], [place]])
		const adopted = await adoptStyledCharacter(h, p, role, 'blue', 'rin')
		const partial = await viewer.player()
		expect(partial.publication?.publicationId).not.toBe(current.publicationId)
		expect(partial.publication?.placeholderIds).toEqual([place])
		expect(partial.registry.entries.find((a) => a.id === role)?.path).toContain(
			adopted.currentContent.contentId,
		)
		await upload(h, place, 'gold', original[0].revision, 'location')
		for (const selection of [target, second]) {
			const updated = await viewer.player(selection)
			compile(updated)
			expect(updated.publication?.placeholderIds).toEqual([])
		}
		expect(
			(await preview()).warnings.filter((w) => w.reason === 'placeholder'),
		).toEqual([])
	})
})

it('后章自动采用共用插画时，已发布的前章也从占位换成正式图', async () => {
	await replayScenario(
		async (h, p) => {
			const id = 'cg-bridge'
			pending(p, id, second.chapterId)
			await scene(p, `@cg ${id}\n: 灯下。 #1111`)
			await scene(p, `@cg ${id}\n: 桥上。 #2222`, second.chapterId)
			await plan(h, p)
			await h.call('workflow.update', {
				workId,
				scopeKind: 'chapter',
				scopeId: chapterId,
				steps: [
					{
						stepId: 'chapter_paint',
						role: 'painter',
						enabled: false,
						gate: 'auto',
					},
				],
			})
			await start(h)
			const first = snapshot(p.database, workId, chapterId)
			const last = snapshot(p.database, workId, second.chapterId)
			expect(first?.scene.script).toContain(`@cg ${id}`)
			expect(first?.publication.placeholderIds).toEqual([])
			expect(first?.assets[0].contentId).toBe(last?.assets[0].contentId)
			expect(
				h.events.flatMap((e) =>
					e.type === 'chapter.changed' && e.payload.reason === 'republish'
						? [e.payload.chapterId]
						: [],
				),
			).toEqual([chapterId, chapterId, second.chapterId])
		},
		(p, _b, mode) => ({
			...artTransport(p, mode, () => 'draw'),
			offlineTurn: assistant,
		}),
	)
})

it('后章出图期间前章有了新稿，采用共用插画不把新稿直接发布', async () => {
	const id = 'cg-bridge'
	await replayScenario(
		async (h, p) => {
			pending(p, id, second.chapterId)
			await scene(p, `@cg ${id}\n: 灯下。 #1111`)
			await scene(p, `@cg ${id}\n: 桥上。 #2222`, second.chapterId)
			const prior = await publishChapter(p, ref, 'production')
			assert(prior.changed)
			await plan(h, p)
			await start(h)
			expect(snapshot(p.database, workId, second.chapterId)?.assets[0].id).toBe(
				id,
			)
			expect(p.store.getChapter(workId, chapterId)?.revision).toBe(2)
			expect(snapshot(p.database, workId, chapterId)?.publication).toEqual(
				prior.publication,
			)
		},
		(p, _b, mode) => ({
			...artTransport(
				p,
				mode,
				() => 'draw',
				async () => {
					await scene(p, `@cg ${id}\n: 尚未审过的新稿。 #1111`)
					p.store.updateChapterStatus(workId, chapterId, 'needs_attention', {
						bumpRevision: true,
					})
				},
			),
			offlineTurn: assistant,
		}),
	)
})

it('待绘插画不盖住舞台；补图后恢复插画指令', async () => {
	await replayScenario(async (h, p) => {
		const id = 'cg-bridge'
		const asset = pending(p, id)
		await scene(p, `@cg ${id}\n: 看桥。 #1111`)
		const result = await publishChapter(p, ref, 'production')
		expect(result.publication).toMatchObject({
			playable: true,
			placeholderIds: [id],
		})
		expect(snapshot(p.database, workId, chapterId)?.scene.script).not.toContain(
			'@cg',
		)
		await upload(h, id, 'teal', asset.revision)
		const updated = snapshot(p.database, workId, chapterId)
		expect(updated?.publication.placeholderIds).toEqual([])
		expect(updated?.scene.script).toContain(`@cg ${id}`)
	})
})

it('audio alone neither hides lost visual staging nor requires replacement visuals', async () => {
	using p = await makeProject(join(await tempdir('scene-staging-'), 'book'))
	await scene(p, '@sound rain\n@shake\n: 灯下。 #cafe')
	expect((await publishChapter(p, ref, 'production')).changed).toBe(true)
	await scene(p, '@sound wind\n: 灯下。 #cafe')
	expect(await publishChapter(p, ref, 'draft')).toMatchObject({
		changed: false,
		problem: expect.stringContaining('重排演出'),
	})
	expect((await publishChapter(p, ref, 'production')).changed).toBe(true)
	await scene(p, ': 灯下。 #cafe')
	expect((await publishChapter(p, ref, 'draft')).changed).toBe(true)
})

it('C24 / B15 / S40：跳过前景删除可选指令，跳过必需插图仍明确返回缺件；R:596 可指定可玩章', async () => {
	await replayScenario(
		async (h, p) => {
			pending(p, 'cg-mist')
			pending(p, 'cg-moon', 'ch-2')
			await scene(p, '@fg cg-mist\n: 雾散。 #1111')
			await scene(p, '@cg cg-moon\n: 月升。 #2222', 'ch-2')
			await plan(h, p)
			await start(h)
			expect(await h.call('workflow.publication', target)).toEqual({
				publicationId: null,
				chapterRevision: 1,
				published: false,
				playable: false,
				placeholderIds: [],
				missingRefs: ['cg-mist'],
			})
			const mist = await failure(h, 'cg-mist')
			const moon = await failure(h, 'cg-moon')
			const required = await h.call('workflow.asset.skip', moon.binding)
			expect(required).toMatchObject({
				receipt: { choice: 'skip', status: 'skipped' },
				affectedChapterIds: ['ch-2'],
				missingRefs: ['cg-moon'],
				publication: {
					published: false,
					playable: false,
					publicationId: null,
					missingRefs: ['cg-moon'],
				},
			})
			const optional = await h.call('workflow.asset.skip', mist.binding)
			expect(optional).toMatchObject({
				receipt: { choice: 'skip', status: 'skipped' },
				affectedChapterIds: [chapterId],
				missingRefs: [],
				publication: {
					published: true,
					playable: true,
					chapterRevision: 1,
					placeholderIds: [],
				},
			})
			expect((await h.call('workflow.chapter.chain', target)).scenes).toEqual([
				{ sceneId, assetIds: [] },
			])
			expect((await h.call('workflow.chapter.chain', second)).scenes).toEqual([
				{ sceneId, assetIds: ['cg-moon'] },
			])
			expect(await h.call('workflow.publication', target)).toEqual(
				optional.publication,
			)
			expect(
				await h.call('workflow.asset.usePlaceholder', moon.binding),
			).toEqual(required)
			await using viewer = await host(p)
			const stage = await viewer.player()
			expect(stage.publication).toEqual(optional.publication)
			expect(stage.script).not.toContain('@fg')
			expect(stage.script).toContain('雾散。')
			compile(stage)
			await expect(viewer.player(second)).rejects.toMatchObject({
				code: 'unpublished',
			})
			expect(
				(await viewer.call('production.playerStatus', { workId })).chapters,
			).toMatchObject([
				{ chapterId, playable: true },
				{ chapterId: 'ch-2', published: false, playable: false },
			])
		},
		(p, _b, mode) => ({ ...artTransport(p, mode), offlineTurn: assistant }),
	)
})

it('B15 / S41：真实占位可编译、可解码、可以试玩；确认必须绑定所见发布，未变化的章节不重启图池', async () => {
	await replayScenario(
		async (h, p) => {
			const assetId = 'cg-stone'
			pending(p, assetId)
			await scene(p, '@cg cg-stone\n: 石桥灯火。 #1111')
			await plan(h, p, { gate: true })
			await start(h)
			const { binding } = await failure(h, assetId)
			const playtest = async () =>
				(await h.call('crew.items', { workId })).items.find(
					(i) => i.decisionRef?.decisionKind === 'playtest',
				)?.decisionRef
			expect(await playtest()).toBeUndefined()
			await using viewer = await host(p)
			await expect(viewer.player()).rejects.toMatchObject({
				code: 'unpublished',
			})
			const result = await h.call('workflow.asset.usePlaceholder', binding)
			expect(result).toMatchObject({
				receipt: { status: 'placeholder', choice: 'placeholder' },
				affectedChapterIds: [chapterId],
				publication: {
					publicationId: expect.any(String),
					chapterRevision: 1,
					published: true,
					playable: true,
					missingRefs: [],
					placeholderIds: [assetId],
				},
			})
			const old = result.publication?.publicationId
			assert(old, '占位发布应产生可绑定的发布标识')
			expect(await h.call('workflow.asset.skip', binding)).toEqual(result)
			const row = (
				await h.call('crew.chapters', { workId, status: 'needs_attention' })
			).rows.find((c) => c.chapterId === chapterId)
			expect(row).toMatchObject({
				status: 'needs_attention',
				playable: true,
				published: true,
				placeholderCount: 1,
				publicationId: old,
			})
			expect(row?.itemIds).toContain(binding.itemId)
			expect(
				h.events.flatMap((e) =>
					e.type === 'chapter.changed' && e.payload.chapterId === chapterId
						? [e.payload.publicationId]
						: [],
				),
			).toEqual([old])
			const placeholder = await viewer.player()
			expect(placeholder.publication).toEqual(result.publication)
			compile(placeholder)
			// 没画成的插画先不放，这一刻照常演，不拿灰图顶替。
			expect(placeholder.script).not.toContain('@cg')
			expect(placeholder.script).toContain('石桥灯火。')
			const ref1 = await playtest()
			assert(ref1?.decisionKind === 'playtest', '占位发布应可试玩')
			await expect(
				h.call(
					'session.proposal.resolve',
					bindDecision(ref1, { publicationId: '看错的发布' }),
				),
			).rejects.toThrow()
			const replacement = await upload(
				h,
				assetId,
				'gold',
				binding.expectedRevision + 1,
			)
			const current = await h.call('workflow.publication', target)
			assert(current.publicationId, '替换占位图后应重新发布')
			expect(current.publicationId).not.toBe(old)
			expect(current.placeholderIds).toEqual([])
			expect(
				p.database
					.prepare(
						'SELECT placeholder_ref FROM asset WHERE work_id=? AND asset_id=?',
					)
					.get(workId, assetId),
			).toEqual({ placeholder_ref: null })
			expect((await viewer.player()).registry.entries[0].path).toContain(
				replacement.currentContent.contentId,
			)
			await expect(
				h.call(
					'session.proposal.resolve',
					bindDecision(ref1, { publicationId: old }),
				),
			).rejects.toThrow()
			const ref2 = await playtest()
			assert(ref2?.decisionKind === 'playtest', '替换占位图后应重新确认试玩')
			expect(ref2.proposalId).not.toBe(ref1.proposalId)
			const before = p.database
				.prepare(
					'SELECT attempt_id FROM asset_attempt WHERE work_id=? ORDER BY rowid',
				)
				.all(workId)
			await h.call(
				'session.proposal.resolve',
				bindDecision(ref2, { publicationId: current.publicationId }),
			)
			await h.idle()
			expect(
				p.database
					.prepare(
						'SELECT attempt_id FROM asset_attempt WHERE work_id=? ORDER BY rowid',
					)
					.all(workId),
			).toEqual(before)
			expect(
				p.database
					.prepare(
						'SELECT status,publication_id FROM gate_part WHERE publication_id=?',
					)
					.get(current.publicationId),
			).toMatchObject({
				status: 'accepted',
				publication_id: current.publicationId,
			})
			expect(() =>
				p.database
					.prepare(
						'UPDATE chapter_publication SET chapter_revision=99 WHERE publication_id=?',
					)
					.run(old),
			).toThrow('已发布的快照不可改写')
		},
		(p, _b, mode) => ({ ...artTransport(p, mode), offlineTurn: assistant }),
	)
})

it('表情差分监修一直不过：按配置重绘后先用最后一张并发布，不落占位图', async () => {
	const base = 'rin/coat/neutral'
	const expression = 'rin/coat/earnest'
	const feedback = '表情差分未无损保留服装轮廓，必须重绘。'
	await replayScenario(
		async (h, p) => {
			await p.write(
				projectFiles.character({ workId, volumeId, level: 'work' }, 'rin'),
				{
					formatVersion,
					entries: [
						{ id: 'rin', name: '凛', aliases: [], status: 'confirmed' },
					],
				},
			)
			for (const assetId of [base, expression]) {
				p.store.upsertAsset({
					workId,
					assetId,
					kind: assetId === base ? 'character' : 'expression',
					baseAssetId: assetId === base ? undefined : base,
					scopeId: workId,
					scopeLevel: 'work',
					filePath: `assets/${assetId}.webp`,
					metadata: { characterId: 'rin', outfitId: 'coat', chapterId },
				})
			}
			await scene(p, `@show ${expression} left\nrin: 石桥灯火。 #1111`)
			const configured = await plan(h, p, { inspect: true, gate: true })
			await h.call('workflow.update', {
				workId,
				scopeKind: 'work',
				steps: configured.steps.map(({ stepId, role, enabled, gate }) => ({
					stepId,
					role,
					enabled,
					gate,
					...(stepId === 'chapter_paint'
						? { maxRetries: 1, failurePolicy: 'use_placeholder' as const }
						: {}),
				})),
			})
			await start(h)
			expect(listAssetCandidates(p, workId, expression)).toMatchObject([
				{ state: 'rejected', inspectionSummary: feedback },
				{
					state: 'adopted',
					inspectionSummary: expect.stringContaining(feedback),
				},
			])
			expect(p.store.getAsset(workId, expression)).toMatchObject({
				status: 'drawn',
				revision: 2,
			})
			await using viewer = await host(p)
			const published = await viewer.player()
			expect(published.publication).toMatchObject({
				published: true,
				playable: true,
				missingRefs: [],
				placeholderIds: [],
			})
			compile(published)
		},
		(p, _b, mode) => ({
			...artTransport(p, mode, () => 'draw', undefined, true),
			offlineTurn(n, body) {
				const last = JSON.parse(body).messages.at(-1)
				if (last.role !== 'user') return assistant(n, body)
				const prompt = JSON.stringify(last.content)
				const assetId = prompt.match(/资产「([^」]+)」/u)?.[1]
				if (assetId !== base && assetId !== expression)
					return assistant(n, body)
				if (prompt.includes('art_paint'))
					return kernelSse('art_paint', {
						assetId,
						kind: assetId === base ? 'character' : 'expression',
						subject: '穿外套的凛',
						pose: '正面站立',
						mood: '恳切',
						expressionCue: '眉微蹙，直视前方',
					})
				const versionId = prompt.match(/候选版本「([^」]+)」/u)?.[1]
				if (!versionId) return assistant(n, body)
				if (assetId === base) return inspect(base, versionId, 'pass')
				const ok = { pass: true, reason: '符合画风。' }
				return kernelSse('art_inspect', {
					assetId,
					versionId,
					verdict: 'reject',
					feedback,
					failedChecks: ['identity'],
					scores: {
						identity: 0.3,
						anchors: 1,
						description: 1,
						style: 1,
						artifacts: 1,
					},
					styleItems: {
						lineWeight: ok,
						skin: ok,
						shadowDepth: ok,
						fragmentTexture: ok,
					},
				})
			},
		}),
	)
})

it('立绘两次都超出画面：先用画好的图并发布，不落占位图', async () => {
	const assetId = 'rom/rags/neutral'
	await replayScenario(
		async (h, p) => {
			await p.write(
				projectFiles.character({ workId, volumeId, level: 'work' }, 'rom'),
				{
					formatVersion,
					entries: [
						{ id: 'rom', name: '罗姆', aliases: [], status: 'confirmed' },
					],
				},
			)
			p.store.upsertAsset({
				workId,
				assetId,
				kind: 'character',
				scopeId: workId,
				scopeLevel: 'work',
				filePath: `assets/${assetId}.webp`,
				metadata: { characterId: 'rom', outfitId: 'rags', chapterId },
			})
			await scene(p, `@show ${assetId} left\nrom: 有事？ #1111`)
			const configured = await plan(h, p, { gate: true })
			await h.call('workflow.update', {
				workId,
				scopeKind: 'work',
				steps: configured.steps.map(({ stepId, role, enabled, gate }) => ({
					stepId,
					role,
					enabled,
					gate,
					...(stepId === 'chapter_paint'
						? { maxRetries: 1, failurePolicy: 'use_placeholder' as const }
						: {}),
				})),
			})
			await start(h)
			expect(listAssetCandidates(p, workId, assetId)).toMatchObject([
				{ state: 'rejected' },
				{ state: 'adopted' },
			])
			await using viewer = await host(p)
			expect((await viewer.player()).publication).toMatchObject({
				published: true,
				missingRefs: [],
				placeholderIds: [],
			})
		},
		() => ({
			imageEngine: {
				async renderImage({ width, height }) {
					const bytes = await sharp({
						create: { width, height, channels: 4, background: '#00000000' },
					})
						.composite([
							{
								input: {
									create: {
										width,
										height: Math.floor(height / 2),
										channels: 4,
										background: '#598db7',
									},
								},
								gravity: 'south',
							},
						])
						.png()
						.toBuffer()
					return { bytes, mimeType: 'image/png' }
				},
			},
			offlineTurn(n, body) {
				const last = JSON.parse(body).messages.at(-1)
				if (
					last.role === 'user' &&
					JSON.stringify(last.content).includes(`资产「${assetId}」`)
				)
					return kernelSse('art_paint', {
						assetId,
						kind: 'character',
						subject: '高大的罗姆',
						pose: '正面站立',
						mood: '沉稳',
					})
				return assistant(n, body)
			},
		}),
	)
})

it('S43：在实际舞台改句重编译，正式换表情才更新发布与热换资源；R:596 指定第二章', async () => {
	await replayScenario(async (h, p) => {
		const role = 'rin/coat/neutral'
		await p.write(
			projectFiles.character({ workId, volumeId, level: 'work' }, 'rin'),
			{
				formatVersion,
				entries: [{ id: 'rin', name: '凛', aliases: [], status: 'confirmed' }],
			},
		)
		const image = await adoptStyledCharacter(h, p, role, 'blue', 'rin')
		await scene(p, '@show rin/coat/neutral left\nrin: 石桥灯火。 #1111')
		await plan(h, p, { paint: false })
		await start(h)
		expect(h.requests.length).toBeGreaterThan(0)
		await using viewer = await host(p)
		const initial = await viewer.player()
		expect(initial.registry.entries[0].path).toContain(
			image.currentContent.contentId,
		)
		compile(initial)
		const { editorId, chapter } = await viewer.call('editor.open', target)
		const edited = await viewer.call('editor.editLine', {
			...target,
			editorId,
			expectedRevision: chapter.revision,
			sceneId,
			edit: {
				kind: 'text',
				lineId: '1111',
				previous: 'rin: 石桥灯火。',
				next: 'rin: 雨已经停了。',
			},
		})
		expect(edited.scenes[0].nvs).toContain('雨已经停了。 #1111')
		await expect.poll(() => viewer.changed().at(-1)?.chapterRevision).toBe(2)
		const revised = await viewer.player()
		expect(revised.publication?.publicationId).not.toBe(
			initial.publication?.publicationId,
		)
		expect(viewer.changed().at(-1)).toMatchObject({
			publicationId: revised.publication?.publicationId,
			chapterId,
			reason: 'edit',
		})
		expect(revised.registry.entries).toEqual(initial.registry.entries)
		expect(revised.script).toContain('雨已经停了。 #1111')
		const styleRef = p.store.getAsset(workId, 'main_visual')?.currentContent
		assert(styleRef, '生成未采用候选时应绑定正式画风')
		const unadopted = await registerPainterCandidate(p, {
			workId,
			volumeId,
			assetId: role,
			kind: 'character',
			styleRef,
			metadata: { characterId: 'rin' },
			depicts: { characters: ['rin'] },
			imageData: await picture('crimson'),
		})
		expect(unadopted.candidate.state).toBe('pending')
		const stillRevised = await viewer.player()
		expect(stillRevised.publication?.publicationId).toBe(
			revised.publication?.publicationId,
		)
		expect(stillRevised.registry.entries).toEqual(revised.registry.entries)
		const image2 = await adoptStyledCharacter(h, p, role, 'violet', 'rin')
		const fresh = await viewer.player()
		expect(fresh.publication?.publicationId).not.toBe(
			revised.publication?.publicationId,
		)
		expect(fresh.registry.entries[0].path).toContain(
			image2.currentContent.contentId,
		)
		expect(
			h.events.flatMap((e) =>
				e.type === 'asset.changed' && e.payload.assetId === role
					? [e.payload.chapterIds]
					: [],
			),
		).toEqual([[], [chapterId]])
		const secondStage = await viewer.player(second)
		expect(secondStage.chapter.chapterId).toBe('ch-2')
		expect(secondStage.publication).toMatchObject({
			published: true,
			playable: true,
		})
		expect(secondStage.publication?.publicationId).not.toBe(
			fresh.publication?.publicationId,
		)
		compile(secondStage)
		expect(
			(await viewer.call('production.playerStatus', { workId })).chapters,
		).toMatchObject([
			{ chapterId, published: true, playable: true },
			{ chapterId: 'ch-2', published: true, playable: true },
		])
		expect((await viewer.player()).chapter.chapterId).toBe(chapterId)
		compile(fresh)
	})
})

it('S36 / B11：两次实际改稿期间旧链保持冻结输入；落后的交付仅保留候选，不清掉更新发布', async () => {
	let release = Promise.withResolvers<void>()
	let entered = false
	await replayScenario(
		async (h, p) => {
			const assetId = 'cg-late'
			const pendingCg = pending(p, assetId)
			await p.write(
				projectFiles.assetRegistry({ level: 'work', volumeId, workId }),
				{
					formatVersion,
					entries: [
						{
							id: assetId,
							type: 'cg',
							path: pendingCg.filePath,
							status: 'pending',
							aliases: [],
						},
					],
				},
			)
			await scene(p, '@cg cg-late\n: 雨落。 #1111')
			await plan(h, p)
			await using viewer = await host(p)
			// 夹具里 viewer 是第二套独立运行时；先完成它的启动恢复，避免在 h 在途出图时对同一数据库误做崩溃恢复。
			await viewer.call('crew.overview', { workId })
			await h.call('crew.start', { workId })
			let latest: string | undefined
			try {
				await expect.poll(() => entered, { timeout: 5000 }).toBe(true)
				const { editorId, chapter } = await viewer.call('editor.open', target)
				const edit = (
					expectedRevision: string,
					previous: string,
					next: string,
				) =>
					viewer.call('editor.editLine', {
						...target,
						editorId,
						expectedRevision,
						sceneId,
						edit: { kind: 'text', lineId: '1111', previous, next },
					})
				const first = await edit(chapter.revision, ': 雨落。', ': 风起。')
				await edit(first.revision, ': 风起。', ': 放晴了。')
				await expect
					.poll(() => viewer.changed().at(-1)?.chapterRevision)
					.toBe(3)
				expect((await h.call('workflow.publication', target)).published).toBe(
					false,
				)
				const replacement = await upload(h, assetId, 'gold', 1)
				const current = await viewer.player()
				latest = current.publication?.publicationId ?? undefined
				expect(current.publication).toMatchObject({
					playable: true,
					chapterRevision: 3,
				})
				expect(current.script).toContain('放晴了。')
				expect(current.registry.entries[0].path).toContain(
					replacement.currentContent.contentId,
				)
			} finally {
				release.resolve()
			}
			await h.idle()
			const started = h.events.find(
				(e) =>
					e.type === 'workflow.assetChanged' &&
					e.payload.status === 'painting' &&
					e.payload.assetId === assetId,
			)
			if (started?.type !== 'workflow.assetChanged')
				throw new Error('没有开始旧稿的绘制。')
			const attempt = getAttempt(p, workId, started.payload.attemptId)
			expect(attempt).toMatchObject({
				status: 'superseded',
				input: {
					inputChapterRevision: 1,
					assetRevision: 1,
					description: '雨后石桥的近景 · cg-late',
				},
			})
			assert(attempt.groupId && attempt.candidateId, '迟到的旧稿应进入候选组')
			const pendingGroup = await h.call('bibleAssets.candidates', {
				workId,
				assetId,
				groupId: attempt.groupId,
			})
			expect(pendingGroup.candidates).toMatchObject([
				{
					candidateId: attempt.candidateId,
					targetRevision: 1,
					state: 'pending',
				},
			])
			await expect(
				h.call('bibleAssets.adoptCandidate', {
					workId,
					assetId,
					candidateId: attempt.candidateId,
					targetRevision: 1,
				}),
			).rejects.toThrow()
			expect((await publishChapter(p, ref, 'production', 1)).changed).toBe(
				false,
			)
			expect(
				snapshot(p.database, workId, chapterId)?.publication.publicationId,
			).toBe(latest)
			expect((await viewer.player()).publication?.publicationId).toBe(latest)
			expect(
				p.database
					.prepare(
						'SELECT count(*) n FROM chapter_publication WHERE work_id=? AND chapter_id=?',
					)
					.get(workId, chapterId)?.n,
			).toBe(1)
			await h.restart()
			expect(
				(
					await h.call('bibleAssets.candidates', {
						workId,
						assetId,
						groupId: attempt.groupId,
					})
				).candidates,
			).toMatchObject([
				{
					candidateId: attempt.candidateId,
					targetRevision: 1,
					state: 'pending',
				},
			])
			expect((await viewer.player()).publication?.publicationId).toBe(latest)
			const reopened = await viewer.call('editor.open', target)
			await viewer.call('editor.editLine', {
				...target,
				editorId: reopened.editorId,
				expectedRevision: reopened.chapter.revision,
				sceneId,
				edit: {
					kind: 'insert',
					afterLineId: '1111',
					lineId: '2222',
					text: ': 桥下水声渐缓。',
				},
			})
			await expect
				.poll(() => p.store.getChapter(workId, chapterId)?.revision)
				.toBe(4)
			// 旧稿的绘制已经作废，这一章没有别的活在等：改稿马上能玩到。
			await expect
				.poll(async () => (await viewer.player()).publication?.chapterRevision)
				.toBe(4)
			const afterSwitch = await viewer.player()
			expect(afterSwitch.publication?.publicationId).not.toBe(latest)
			expect(afterSwitch.script).toContain('桥下水声渐缓。')
			compile(afterSwitch)
		},
		(p, _b, mode) => {
			entered = false
			release = Promise.withResolvers<void>()
			return {
				...artTransport(
					p,
					mode,
					() => 'draw',
					async () => {
						entered = true
						await release.promise
					},
				),
				offlineTurn: assistant,
			}
		},
	)
})

it('S41：画风变更标记依赖造型过期但保留既有可玩发布；新画风造型采用后自动重新发布并刷新试玩门禁', async () => {
	await replayScenario(async (h, p) => {
		const role = 'rin/coat/neutral'
		await p.write(
			projectFiles.character({ workId, volumeId, level: 'work' }, 'rin'),
			{
				formatVersion,
				entries: [{ id: 'rin', name: '凛', aliases: [], status: 'confirmed' }],
			},
		)
		const initialOutfit = await adoptStyledCharacter(h, p, role, 'blue', 'rin')
		await scene(p, '@show rin/coat/neutral left\nrin: 石桥灯火。 #1111')
		await plan(h, p, { paint: false, gate: true })
		await start(h)
		const playtest = async () =>
			(await h.call('crew.items', { workId })).items.find(
				(i) => i.decisionRef?.decisionKind === 'playtest',
			)?.decisionRef
		const ref1 = await playtest()
		assert(ref1?.decisionKind === 'playtest', '首章发布应可试玩')
		await using viewer = await host(p)
		const pub1 = await viewer.player()
		const previousId = pub1.publication?.publicationId
		assert(previousId, '首次试玩应绑定原造型发布')
		expect(pub1.publication).toMatchObject({
			published: true,
			playable: true,
			chapterRevision: 1,
		})
		expect(pub1.registry.entries[0].path).toContain(
			initialOutfit.currentContent.contentId,
		)
		const styleAsset = p.store.getAsset(workId, 'main_visual')
		assert(styleAsset?.currentContent, '替换前应存在正式画风')
		const newStyle = await h
			.call('bibleAssets.replaceUpload', {
				workId,
				assetId: 'main_visual',
				targetRevision: styleAsset.revision,
				kind: 'style',
				dataBase64: (await picture('indigo')).toString('base64'),
			})
			.then(requireFormalWrite)
		expect(newStyle.staleDependentAssetIds).toEqual([role])
		expect(p.store.getAsset(workId, role)?.status).toBe('stale')
		// 过期不拆毁既有可玩发布，也不能把过期造型当最新成果重发。
		expect((await viewer.player()).publication?.publicationId).toBe(previousId)
		expect(await publishChapter(p, ref, 'production', 1)).toMatchObject({
			changed: false,
			publication: {
				publicationId: previousId,
				missingRefs: [role],
			},
		})
		const refreshedOutfit = await adoptStyledCharacter(
			h,
			p,
			role,
			'green',
			'rin',
		)
		expect(p.store.getAsset(workId, role)).toMatchObject({
			status: 'drawn',
			metadata: { styleRef: newStyle.currentContent },
		})
		const pub2 = await viewer.player()
		const currentId = pub2.publication?.publicationId
		assert(currentId, '更新造型后应发布新版本')
		expect(currentId).not.toBe(previousId)
		expect(pub2.registry.entries[0].path).toContain(
			refreshedOutfit.currentContent.contentId,
		)
		compile(pub2)
		await expect(
			h.call(
				'session.proposal.resolve',
				bindDecision(ref1, { publicationId: previousId }),
			),
		).rejects.toThrow()
		const ref2 = await playtest()
		assert(ref2?.decisionKind === 'playtest', '新造型发布应重新确认试玩')
		expect(ref2.proposalId).not.toBe(ref1.proposalId)
		await h.call(
			'session.proposal.resolve',
			bindDecision(ref2, { publicationId: currentId }),
		)
		await h.idle()
		expect(
			p.database
				.prepare(
					'SELECT status,publication_id FROM gate_part WHERE publication_id=?',
				)
				.get(currentId),
		).toMatchObject({
			status: 'accepted',
			publication_id: currentId,
		})
	})
})

it('插画被内容审核拒绝：自动换含蓄的画法重画并发布；一直不过就先不放，不拦章节', async () => {
	for (const outcome of ['draw', 'refuse'] as const)
		await replayScenario(
			async (h, p) => {
				pending(p, 'cg-stone')
				await scene(p, '@cg cg-stone\n: 石桥灯火。 #1111')
				const configured = await plan(h, p)
				await h.call('workflow.update', {
					workId,
					scopeKind: 'work',
					steps: configured.steps.map(({ stepId, role, enabled, gate }) => ({
						stepId,
						role,
						enabled,
						gate,
						maxRetries: stepId === 'chapter_paint' ? 1 : undefined,
					})),
				})
				await start(h)
				const publication = await h.call('workflow.publication', target)
				expect(publication).toMatchObject({
					playable: true,
					placeholderIds: outcome === 'draw' ? [] : ['cg-stone'],
				})
				expect(h.requests.some((raw) => raw.includes('换含蓄的画法'))).toBe(
					true,
				)
			},
			(p, _b, mode) => {
				let n = 0
				return {
					...artTransport(p, mode, () => (++n === 1 ? 'refuse' : outcome)),
					offlineTurn: assistant,
				}
			},
		)
})

it('G2 B2：人工试玩之前，次章优先不能改变首章资格', async () => {
	await replayScenario(async (h, p) => {
		await plan(h, p, { gate: true })
		await h.call('workflow.chapter.setPriority', {
			...second,
			priority: true,
			expectedRevision: 1,
		})
		await start(h)
		expect((await h.item()).decisionRef.decisionKind).toBe('playtest')
		expect((await h.call('workflow.publication', target)).playable).toBe(true)
		expect((await h.call('workflow.publication', second)).published).toBe(false)
		expect(
			p.database
				.prepare(
					"SELECT count(*) n FROM workflow_step_state WHERE scope_id='ch-2'",
				)
				.get()?.n,
		).toBe(0)
	})
})

it('G2 B2：首章有必需缺图时，人工试玩不能被跳过', async () => {
	await replayScenario(
		async (h, p) => {
			pending(p, 'cg-stone')
			await scene(p, '@cg cg-stone\n: 雨落。 #1111')
			await plan(h, p, { gate: true })
			await start(h)
			await failure(h, 'cg-stone')
			expect((await h.call('workflow.publication', target)).playable).toBe(
				false,
			)
			expect((await h.call('workflow.publication', second)).published).toBe(
				false,
			)
		},
		(p, _b, mode) => ({ ...artTransport(p, mode), offlineTurn: assistant }),
	)
})

for (const action of ['placeholder', 'upload', 'retry', 'stopped'] as const) {
	it(`G2R2 N2 / G2 B3：首章补齐后的门禁及生产需求 ${action}`, async () => {
		await replayScenario(
			async (h, p) => {
				const assetId = 'cg-stone'
				pending(p, assetId)
				await scene(p, '@cg cg-stone\n: 石桥灯火。 #1111')
				await plan(h, p, { gate: true })
				await start(h)
				const { binding } = await failure(h, assetId)
				if (action === 'stopped') await h.call('crew.stop', { workId })
				if (action === 'retry') {
					await h.call('workflow.asset.retry', { ...binding, mode: 'same' })
					await h.idle()
				} else if (action === 'upload') {
					await h.call('bibleAssets.replaceUpload', {
						...binding,
						targetRevision: binding.expectedRevision,
						kind: 'cg',
						anchorId: chapterId,
						dataBase64: (await picture('teal')).toString('base64'),
					})
				} else await h.call('workflow.asset.usePlaceholder', binding)
				const current = await h.call('workflow.publication', target)
				expect(current.playable).toBe(true)
				assert(current.publicationId, '首章可玩时应有发布标识')
				const playtest = (await h.call('crew.items', { workId })).items.find(
					(i) => i.decisionRef?.decisionKind === 'playtest',
				)?.decisionRef
				assert(
					playtest?.decisionKind === 'playtest',
					'素材恢复后应可确认首章试玩',
				)
				if (action === 'retry') {
					const before = await h.call('crew.queue', {})
					expect((await h.call('workflow.publication', second)).published).toBe(
						false,
					)
					expect(
						(await h.call('crew.items', { workId })).items.find(
							(i) => i.decisionRef?.decisionKind === 'playtest',
						)?.status,
					).toBe('open')
					expect
						.soft(before.entries.find((e) => e.workId === workId))
						.toMatchObject({
							state: 'waiting_confirm',
							productionRequested: true,
						})
					expect
						.soft(
							h.events.filter(
								(e) =>
									e.type === 'crew.alert' &&
									e.payload.workId === workId &&
									(e.payload.kind === 'work_done' ||
										e.payload.summary === '全部章节制作完成。'),
							),
						)
						.toEqual([])
				}
				const { receipt } = await h.call(
					'session.proposal.resolve',
					bindDecision(playtest, { publicationId: current.publicationId }),
				)
				expect(receipt.status).not.toBe('waiting')
				const queue = await h.idle()
				if (action === 'retry') {
					expect(queue.entries.find((e) => e.workId === workId)).toMatchObject({
						state: 'done',
						productionRequested: false,
					})
					expect(
						h.events.filter(
							(e) =>
								e.type === 'crew.alert' &&
								e.payload.workId === workId &&
								e.payload.kind === 'work_done',
						),
					).toHaveLength(1)
				}
				expect(
					p.database
						.prepare('SELECT resume_required FROM work WHERE work_id=?')
						.get(workId)?.resume_required,
				).toBe(0)
				expect(
					(await h.call('crew.items', { workId })).items.filter(
						(i) => i.sourceKind === 'interruption',
					),
				).toEqual([])
				if (action === 'stopped') {
					expect(receipt.status).toBe('held')
					expect(
						queue.entries.find((e) => e.workId === workId)?.manualStop,
					).toBe(true)
					expect((await h.call('workflow.publication', second)).published).toBe(
						false,
					)
					await h.call('crew.resume', { workId })
					await h.idle()
				}
				expect((await h.call('workflow.publication', second)).published).toBe(
					true,
				)
			},
			(p, _b, mode) => {
				let drawn = false
				return {
					...artTransport(p, mode, () => {
						if (drawn) return 'draw'
						drawn = true
						return 'refuse'
					}),
					offlineTurn: assistant,
				}
			},
		)
	})
}
it('G2 B7 / S41：真实 CG 派发使用正式画风身份，画风变更标记旧图过期', async () => {
	await replayScenario(
		async (h, p) => {
			const assetId = 'cg-bridge'
			pending(p, assetId)
			await scene(p, '@cg cg-bridge\n: 夜雨。 #1111')
			await plan(h, p)
			await start(h)
			const style = p.store.getAsset(workId, 'main_visual')
			assert(style?.currentContent, '派发前应有正式画风')
			const image = p.store.getAsset(workId, assetId)
			expect(style.currentContent.contentId).toMatch(/^[a-f0-9]{64}$/u)
			expect(image?.status).toBe('drawn')
			expect(image?.metadata.styleRef).toEqual(style.currentContent)
			const attempt = p.database
				.prepare('SELECT input_ref FROM asset_attempt WHERE asset_id=?')
				.get(assetId)
			assert(typeof attempt?.input_ref === 'string', '派发应冻结实际绘制输入')
			const frozen = JSON.parse(attempt.input_ref)
			expect(frozen.styleRef).toEqual(style.currentContent)
			expect(frozen.styleSnapshotRef?.contentId).not.toBe(
				style.currentContent.contentId,
			)
			const snapshotBytes = await p.readFile(frozen.styleSnapshotRef.path)
			expect(createHash('sha256').update(snapshotBytes).digest('hex')).toBe(
				frozen.styleSnapshotRef.contentId,
			)
			const changed = await h
				.call('bibleAssets.replaceUpload', {
					workId,
					assetId: 'main_visual',
					targetRevision: style.revision,
					kind: 'style',
					dataBase64: (await picture('magenta')).toString('base64'),
				})
				.then(requireFormalWrite)
			expect(changed.staleDependentAssetIds).toContain(assetId)
			expect(p.store.getAsset(workId, assetId)?.status).toBe('stale')
		},
		(p, _b, mode) => ({
			...artTransport(p, mode, () => 'draw'),
			offlineTurn: assistant,
		}),
	)
})
it('G2 B7 / S41：旧正式画风下生成的候选仅保留，不得写入', async () => {
	await replayScenario(async (h, p) => {
		const role = 'rin/coat/neutral'
		await p.write(
			projectFiles.character({ workId, volumeId, level: 'work' }, 'rin'),
			{
				formatVersion,
				entries: [{ id: 'rin', name: '凛', aliases: [], status: 'confirmed' }],
			},
		)
		const original = await adoptStyledCharacter(h, p, role, 'blue', 'rin')
		const style = p.store.getAsset(workId, 'main_visual')
		assert(style?.currentContent, '候选图应绑定修改前的正式画风')
		const candidate = await registerPainterCandidate(p, {
			workId,
			volumeId,
			assetId: role,
			kind: 'character',
			metadata: { characterId: 'rin' },
			depicts: { characters: ['rin'] },
			styleRef: style.currentContent,
			imageData: await picture('navy'),
		})
		await h.call('bibleAssets.replaceUpload', {
			workId,
			assetId: 'main_visual',
			targetRevision: style.revision,
			kind: 'style',
			dataBase64: (await picture('indigo')).toString('base64'),
		})
		await expect(
			h.call('bibleAssets.adoptCandidate', {
				workId,
				assetId: role,
				candidateId: candidate.candidate.candidateId,
				targetRevision: candidate.asset.revision,
			}),
		).rejects.toThrow()
		expect(p.store.getAsset(workId, role)?.currentContent).toEqual(
			original.currentContent,
		)
		expect(
			(
				await h.call('bibleAssets.candidates', {
					workId,
					assetId: role,
					groupId: candidate.candidate.groupId,
				})
			).candidates,
		).toMatchObject([
			{ candidateId: candidate.candidate.candidateId, state: 'pending' },
		])
	})
})

it('G2 B7 追加：新造型尚无正式图时，画风换过以后，创作者仍可点名用旧画风的那张', async () => {
	await replayScenario(async (h, p) => {
		const role = 'rin/coat/neutral'
		const style = await h
			.call('bibleAssets.replaceUpload', {
				workId,
				assetId: 'main_visual',
				targetRevision: 0,
				kind: 'style',
				dataBase64: (await picture('green')).toString('base64'),
			})
			.then(requireFormalWrite)
		const created = await registerPainterCandidate(p, {
			workId,
			volumeId,
			assetId: role,
			kind: 'character',
			metadata: { characterId: 'rin' },
			depicts: { characters: ['rin'] },
			styleRef: style.currentContent,
			imageData: await picture('blue'),
		})
		await h.call('bibleAssets.replaceUpload', {
			workId,
			assetId: 'main_visual',
			targetRevision: style.asset.revision,
			kind: 'style',
			dataBase64: (await picture('indigo')).toString('base64'),
		})
		expect(p.store.getAsset(workId, role)?.revision).toBe(
			created.asset.revision,
		)
		await h.call('bibleAssets.adoptCandidate', {
			workId,
			assetId: role,
			candidateId: created.candidate.candidateId,
			targetRevision: created.asset.revision,
		})
		// 点名用的就算现在的画风，不会马上又被标成过期重画。
		expect(p.store.getAsset(workId, role)).toMatchObject({
			status: 'drawn',
			metadata: {
				styleRef: p.store.getAsset(workId, 'main_visual')?.currentContent,
			},
		})
	})
})

it('G2R2 N2：只补齐一张失败图，另一张仍缺件，不能进入 done 或通知全部完成', async () => {
	await replayScenario(
		async (h, p) => {
			for (const id of ['cg-bridge', 'cg-tree']) pending(p, id)
			await scene(
				p,
				'@cg cg-bridge\n: 雨落。 #aaaa\n@cg cg-tree\n: 风停。 #bbbb',
			)
			await plan(h, p)
			await start(h)
			const left = await failure(h, 'cg-bridge')
			const right = await failure(h, 'cg-tree')
			await h.call('workflow.asset.retry', { ...left.binding, mode: 'same' })
			const queue = await h.idle()
			expect(p.store.getAsset(workId, 'cg-bridge')?.status).toBe('drawn')
			expect((await failure(h, 'cg-tree')).binding).toEqual(right.binding)
			expect((await h.call('workflow.publication', target)).playable).toBe(
				false,
			)
			expect
				.soft(queue.entries.find((e) => e.workId === workId)?.state)
				.toBe('needs_attention')
			expect
				.soft(
					h.events.filter(
						(e) =>
							e.type === 'crew.alert' &&
							e.payload.workId === workId &&
							(e.payload.kind === 'work_done' ||
								e.payload.summary === '全部章节制作完成。'),
					),
				)
				.toEqual([])
			const restarted = await h.restart()
			expect(restarted.entries.find((e) => e.workId === workId)?.state).toBe(
				'needs_attention',
			)
		},
		(p, _b, mode) => {
			let n = 0
			return {
				...artTransport(p, mode, () => (++n <= 2 ? 'refuse' : 'draw')),
				offlineTurn: assistant,
			}
		},
	)
})

it('G2R2 N2：最后一张必需图补齐后，已正式落盘的占位保留提醒，不阻止全作完成', async () => {
	await replayScenario(
		async (h, p) => {
			for (const id of ['cg-bridge', 'cg-tree']) pending(p, id)
			await scene(
				p,
				'@cg cg-bridge\n: 雨落。 #aaaa\n@cg cg-tree\n: 风停。 #bbbb',
			)
			await plan(h, p)
			await start(h)
			const left = await failure(h, 'cg-bridge')
			const right = await failure(h, 'cg-tree')
			await h.call('workflow.asset.usePlaceholder', right.binding)
			await h.call('workflow.asset.retry', { ...left.binding, mode: 'same' })
			const queue = await h.idle()
			expect(await h.call('workflow.publication', target)).toMatchObject({
				playable: true,
				placeholderIds: ['cg-tree'],
			})
			expect((await h.call('workflow.publication', second)).playable).toBe(true)
			expect(
				await h.call('crew.item', { workId, itemId: right.binding.itemId }),
			).toMatchObject({
				sourceKind: 'placeholder',
				status: 'open',
				blockingScope: 'none',
			})
			expect(queue.entries.find((e) => e.workId === workId)).toMatchObject({
				state: 'done',
				productionRequested: false,
			})
			expect(
				h.events.filter(
					(e) =>
						e.type === 'crew.alert' &&
						e.payload.workId === workId &&
						e.payload.kind === 'work_done',
				),
			).toHaveLength(1)
		},
		(p, _b, mode) => {
			let n = 0
			return {
				...artTransport(p, mode, () => (++n <= 2 ? 'refuse' : 'draw')),
				offlineTurn: assistant,
			}
		},
	)
})
