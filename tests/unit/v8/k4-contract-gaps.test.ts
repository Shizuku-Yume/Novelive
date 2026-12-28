import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { formatVersion, projectFiles } from '@novelive/format/model'
import sharp from 'sharp'
import { expect, it, vi } from 'vitest'
import { createCreatorRuntime } from '../../../packages/creator/src/app/host'
import type {
	Command,
	CommandInput,
	CommandOutput,
} from '../../../packages/creator/src/contract'
import {
	adoptFormalAssetCandidate,
	registerPainterCandidate,
	resolveInheritedBible,
} from '../../../packages/creator/src/domain'
import { DomainProject } from '../../../packages/creator/src/domain/project'
import { pendingMarks } from '../../../packages/creator/src/domain/script'
import { indexImportedSource } from '../../../packages/creator/src/domain/source'
import { imageRenderer } from '../../../packages/creator/src/models/image'
import { bindDecision, replayScenario } from '../../fixtures/crew-decisions'
import { imageSmokeConfig } from '../../fixtures/image-models/smoke-config'
import { kernelSse, textSse } from '../../fixtures/kernel-sse'
import { createTestCipher } from '../../fixtures/test-cipher'
import {
	adoptStyledCharacter,
	artTransport,
	chapterId,
	picture,
	ref,
	sceneId,
	volumeId,
	workId,
} from '../../fixtures/v8-k6'
import {
	series,
	volume,
	work,
	workA,
	workB,
} from '../../fixtures/work-packages/series'

const signal = new AbortController().signal

it('插图草稿的 category/note 与视觉草稿的 notes/tags/extra 经结构化字段暂存并穿透 apply 落库', () =>
	replayScenario(async (h, p) => {
		const illuId = 'illu-lighthouse'
		indexImportedSource(p.database, [
			{
				workId,
				volumeId,
				chapters: [
					{
						chapterId,
						title: '第一章',
						paragraphs: [{ id: 'p0001', text: '海湾灯塔。' }],
					},
				],
			},
		])
		p.store.upsertAsset({
			workId,
			assetId: illuId,
			kind: 'illustration',
			scopeLevel: 'work',
			scopeId: workId,
			filePath: 'source/imports/illustrations/illu-lighthouse.webp',
			status: 'drawn',
			metadata: { illustrationId: illuId, selected: true },
		})

		// 1. Illustrations draft structured fields (no JSON in text)
		const illuKey = {
			workId,
			kind: 'review' as const,
			ownerId: 'illustrations',
			baseRevision: 1,
		}
		const illuPut = await h.call('crew.draft.put', {
			...illuKey,
			content: {
				illustrations: [
					{
						illustrationId: illuId,
						selected: true,
						category: '地点',
						note: '灯塔与海湾',
					},
				],
			},
		})
		const illuLoaded = await h.call('crew.draft.get', illuKey)
		expect(illuLoaded.draft?.content.text).toBeUndefined()
		expect(illuLoaded.draft?.content.illustrations).toEqual([
			{
				illustrationId: illuId,
				selected: true,
				category: '地点',
				note: '灯塔与海湾',
			},
		])
		const illuImpact = await h.call('workflow.stage.preview', {
			workId,
			draftId: illuPut.draft.draftId,
		})
		expect(illuImpact.diff.length).toBeGreaterThanOrEqual(2)
		await h.call('workflow.stage.apply', {
			workId,
			draftId: illuPut.draft.draftId,
			impactRef: illuImpact.impactRef,
		})
		const canvas = await h.call('canvas.get', {
			workId,
			kind: 'illustrations',
		})
		expect(canvas.illustrations?.[0]).toMatchObject({
			illustrationId: illuId,
			keep: true,
			category: '地点',
			note: '灯塔与海湾',
			screenedBy: 'user',
		})
		expect(p.store.getAsset(workId, illuId)?.metadata).toMatchObject({
			category: '地点',
			note: '灯塔与海湾',
		})

		// 2. Style visual draft structured fields (notes/tags/extra, both with and without candidateId)
		const workScope = { level: 'work' as const, volumeId, workId }
		await p.write(projectFiles.style(workScope), {
			formatVersion,
			entries: [
				{
					id: 'main_visual',
					status: 'confirmed',
					description: '初始画风',
				},
			],
		})
		const styleReg = await registerPainterCandidate(p, {
			workId,
			volumeId,
			assetId: 'main_visual',
			kind: 'style',
			imageData: await picture('blue'),
		})
		const styleKey = {
			workId,
			kind: 'review' as const,
			ownerId: 'main_visual',
			baseRevision: styleReg.asset.revision,
		}
		const stylePut = await h.call('crew.draft.put', {
			...styleKey,
			content: {
				visual: {
					assetId: 'main_visual',
					candidateId: styleReg.candidate.candidateId,
					notes: '低饱和的港口和偏冷的水彩夜色',
					tags: ['高饱和霓虹', '厚涂油光'],
					extra: '背景层次更柔和',
				},
			},
		})
		const styleLoaded = await h.call('crew.draft.get', styleKey)
		expect(styleLoaded.draft?.content.text).toBeUndefined()
		expect(styleLoaded.draft?.content.visual).toEqual({
			assetId: 'main_visual',
			candidateId: styleReg.candidate.candidateId,
			notes: '低饱和的港口和偏冷的水彩夜色',
			tags: ['高饱和霓虹', '厚涂油光'],
			extra: '背景层次更柔和',
		})
		const styleImpact = await h.call('workflow.stage.preview', {
			workId,
			draftId: stylePut.draft.draftId,
		})
		await h.call('workflow.stage.apply', {
			workId,
			draftId: stylePut.draft.draftId,
			impactRef: styleImpact.impactRef,
		})
		const styleBible = await resolveInheritedBible(p, workScope)
		expect(styleBible.style[0]).toMatchObject({
			description: '低饱和的港口和偏冷的水彩夜色',
			negativePrompts: ['高饱和霓虹', '厚涂油光'],
			supplement: '背景层次更柔和',
		})
		expect(p.store.getAsset(workId, 'main_visual')?.metadata).toMatchObject({
			description: '低饱和的港口和偏冷的水彩夜色',
			notes: '低饱和的港口和偏冷的水彩夜色',
			negativePrompts: ['高饱和霓虹', '厚涂油光'],
			tags: ['高饱和霓虹', '厚涂油光'],
			extra: '背景层次更柔和',
		})

		// Text-only revisit update on style (no candidateId)
		const afterRev = p.store.getAsset(workId, 'main_visual')?.revision ?? 0
		const styleTextOnly = await h.call('crew.draft.put', {
			...styleKey,
			baseRevision: afterRev,
			content: {
				visual: {
					assetId: 'main_visual',
					notes: '微暖暮色与细腻纸纹',
					tags: ['塑料光泽'],
					extra: '保留雾气透视',
				},
			},
		})
		const textImpact = await h.call('workflow.stage.preview', {
			workId,
			draftId: styleTextOnly.draft.draftId,
		})
		expect(textImpact.diff.length).toBeGreaterThanOrEqual(3)
		await h.call('workflow.stage.apply', {
			workId,
			draftId: styleTextOnly.draft.draftId,
			impactRef: textImpact.impactRef,
		})
		const updatedStyleBible = await resolveInheritedBible(p, workScope)
		expect(updatedStyleBible.style[0]).toMatchObject({
			description: '微暖暮色与细腻纸纹',
			negativePrompts: ['塑料光泽'],
			supplement: '保留雾气透视',
		})

		// 3. Character look draft structured fields survive apply into character costume & asset metadata
		await p.write(projectFiles.character(workScope, 'alice'), {
			formatVersion,
			entries: [
				{
					id: 'alice',
					status: 'confirmed',
					name: '爱丽丝',
					aliases: [],
					costumes: [{ id: 'casual', description: '旧风衣' }],
				},
			],
		})
		const lookReg = await registerPainterCandidate(p, {
			workId,
			volumeId,
			assetId: 'alice/casual/neutral',
			kind: 'character',
			depicts: { characters: ['alice'] },
			metadata: { characterId: 'alice', outfitId: 'casual' },
			styleRef:
				p.store.getAsset(workId, 'main_visual')?.currentContent ?? undefined,
			imageData: await picture('red'),
		})
		const lookPut = await h.call('crew.draft.put', {
			workId,
			kind: 'review',
			ownerId: 'alice/casual/neutral',
			baseRevision: lookReg.asset.revision,
			content: {
				visual: {
					assetId: 'alice/casual/neutral',
					candidateId: lookReg.candidate.candidateId,
					notes: '深蓝长风衣配黄铜纽扣',
					tags: ['过度装饰'],
					extra: '衣领略微立起',
				},
			},
		})
		const lookImpact = await h.call('workflow.stage.preview', {
			workId,
			draftId: lookPut.draft.draftId,
		})
		await h.call('workflow.stage.apply', {
			workId,
			draftId: lookPut.draft.draftId,
			impactRef: lookImpact.impactRef,
		})
		const charBible = await resolveInheritedBible(p, workScope)
		expect(
			charBible.character
				.find((c) => c.id === 'alice')
				?.costumes?.find((c) => c.id === 'casual')?.description,
		).toBe('深蓝长风衣配黄铜纽扣')
		expect(
			p.store.getAsset(workId, 'alice/casual/neutral')?.metadata,
		).toMatchObject({
			description: '深蓝长风衣配黄铜纽扣',
			notes: '深蓝长风衣配黄铜纽扣',
			tags: ['过度装饰'],
			extra: '衣领略微立起',
		})
	}))

it('双卷工程中 editor.imageRevision / editor.regenerateImage / editor.selectImage 解析卷级、作品级与库内待画图', async () => {
	const root = await mkdtemp(join(tmpdir(), 'novelive-v8-64-vol-img-'))
	const cassetteDir = join(root, 'cassettes')
	const vol1 = 'v0001'
	const vol2 = 'v0002'
	const ch2 = 'ch-vol2-1'
	const sc2 = '22334455'
	const pngBytes = await sharp({
		create: { width: 64, height: 64, channels: 4, background: '#336699' },
	})
		.png()
		.toBuffer()
	const webpBytes = await sharp({
		create: { width: 64, height: 64, channels: 4, background: '#884422' },
	})
		.webp()
		.toBuffer()
	// Pre-record strict replay cassettes via the real imageRenderer so request
	// bodies match OpenAI SDK serialization byte-for-byte.
	const cfg = imageSmokeConfig('https://relay.invalid', 'offline-placeholder')
	const render = imageRenderer(cfg, {
		replay: {
			mode: 'record',
			directory: cassetteDir,
			fetch: async (url, init) =>
				new Response(
					JSON.stringify({
						created: 1_700_000_000,
						data: (await new Request(url, init).text()).includes('harbor')
							? [Buffer.from('broken'), webpBytes, pngBytes].map((bytes) => ({
									b64_json: bytes.toString('base64'),
								}))
							: [{ b64_json: pngBytes.toString('base64') }],
					}),
					{ status: 200, headers: { 'content-type': 'application/json' } },
				),
		},
	})
	const recBg = await render(
		'harbor (增加灯火)',
		[],
		{ width: 1920, height: 1080 },
		false,
	)
	if ('error' in recBg) throw new Error(recBg.error.message)
	const recChar = await render(
		'alice (更清爽)',
		[],
		{ width: 1024, height: 1440 },
		true,
	)
	if ('error' in recChar) throw new Error(recChar.error.message)

	vi.stubEnv('NL_REPLAY', 'strict')
	vi.stubEnv('NL_CASSETTE_DIR', cassetteDir)
	const project = await DomainProject.create(join(root, 'project'), {
		...series,
		formatVersion,
		volumeIds: [vol1, vol2],
	})
	const runtime = createCreatorRuntime({
		dataDir: join(root, 'data'),
		generation: 1,
		cipher: createTestCipher(),
		keychainAvailable: true,
	})
	const call = <K extends Command>(name: K, input: CommandInput<K>) =>
		runtime.registry.run(name, input, signal) as Promise<CommandOutput<K>>
	try {
		await project.write(projectFiles.volume(vol1), {
			...volume,
			formatVersion,
			volumeId: vol1,
			workIds: [workA],
		})
		await project.write(projectFiles.volume(vol2), {
			...volume,
			formatVersion,
			volumeId: vol2,
			workIds: [workB],
		})
		await project.write(projectFiles.work(vol1, workA), {
			...work,
			formatVersion,
			workId: workA,
			title: '第一卷',
			chapterIds: [],
		})
		await project.write(projectFiles.work(vol2, workB), {
			...work,
			formatVersion,
			workId: workB,
			title: '第二卷',
			chapterIds: [ch2],
		})
		const ch2Ref = { volumeId: vol2, workId: workB, chapterId: ch2 }
		await project.write(projectFiles.chapter(ch2Ref), {
			formatVersion,
			chapterId: ch2,
			title: '夜港',
			sceneIds: [sc2],
			paragraphIds: ['p0001'],
			cg: [],
		})
		await project.writeFile(
			projectFiles.scene(ch2Ref, sc2),
			'scene 夜港\nsource p0001-p0001\n\n: 潮声。 #aaaa\n',
		)
		await project.writeFile(projectFiles.chapterText(ch2), '潮声。')
		project.store.upsertWork({ workId: workA, volumeId: vol1, title: '第一卷' })
		project.store.upsertWork({ workId: workB, volumeId: vol2, title: '第二卷' })
		project.store.upsertChapter({
			...ch2Ref,
			title: '夜港',
			seq: 1,
			status: 'published',
			published: true,
		})

		// Volume-level registry asset (only in volumes/v0002/assets/registry.json, NOT series!)
		const volBgId = 'harbor/night'
		const volBgPath = `volumes/${vol2}/assets/backgrounds/harbor/night.webp`
		await project.write(
			projectFiles.assetRegistry({ level: 'volume', volumeId: vol2 }),
			{
				formatVersion,
				entries: [
					{
						id: volBgId,
						path: volBgPath,
						type: 'location',
						status: 'drawn',
						depicts: { characters: [], location: 'harbor' },
						aliases: [],
					},
				],
			},
		)
		await project.writeFile(volBgPath, webpBytes)
		project.store.upsertAsset({
			workId: workB,
			assetId: volBgId,
			kind: 'location',
			scopeLevel: 'volume',
			scopeId: vol2,
			filePath: volBgPath,
			status: 'drawn',
			revision: 1,
			depicts: { characters: [], location: 'harbor' },
		})

		// Work-level registry character asset (only in volumes/v0002/works/workB/assets/registry.json)
		const workCharId = 'alice/coat/neutral'
		const workCharPath = `volumes/${vol2}/works/${workB}/assets/characters/alice/coat/neutral.webp`
		await project.write(
			projectFiles.assetRegistry({
				level: 'work',
				volumeId: vol2,
				workId: workB,
			}),
			{
				formatVersion,
				entries: [
					{
						id: workCharId,
						path: workCharPath,
						type: 'character',
						status: 'drawn',
						depicts: { characters: ['alice'] },
						aliases: [],
					},
				],
			},
		)
		await project.writeFile(workCharPath, webpBytes)
		project.store.upsertAsset({
			workId: workB,
			assetId: workCharId,
			kind: 'character',
			scopeLevel: 'work',
			scopeId: workB,
			filePath: workCharPath,
			status: 'drawn',
			revision: 1,
			depicts: { characters: ['alice'] },
		})

		// DB-only pending asset listed by crew.rework.scope
		const dbOnlyId = 'cg-lighthouse'
		project.store.upsertAsset({
			workId: workB,
			assetId: dbOnlyId,
			kind: 'cg',
			scopeLevel: 'work',
			scopeId: workB,
			filePath: `volumes/${vol2}/works/${workB}/assets/cg/cg-lighthouse.webp`,
			status: 'pending',
			revision: 1,
		})

		await mkdir(join(root, 'data', 'projects'), { recursive: true })
		await writeFile(join(root, 'data', 'projects', workB), project.root)
		await call('config.update', { models: { image: cfg } })

		// Every asset listed by crew.rework.scope must resolve in editor.imageRevision
		const scoped = await call('crew.rework.scope', { workId: workB })
		const scopedIds = scoped.targets.map((t) => t.targetId)
		expect(scopedIds).toEqual(
			expect.arrayContaining([volBgId, workCharId, dbOnlyId]),
		)
		for (const id of scopedIds) {
			const rev = await call('editor.imageRevision', {
				workId: workB,
				assetId: id,
			})
			expect(rev.revision).toBeTruthy()
		}
		await expect(
			call('editor.imageRevision', {
				workId: workB,
				assetId: 'missing/asset',
			}),
		).rejects.toMatchObject({ code: 'not_found' })

		// Both background requests return two good images and an unreadable one.
		const bgBefore = await call('editor.imageRevision', {
			workId: workB,
			assetId: volBgId,
		})
		const regenBg = await call('editor.regenerateImage', {
			workId: workB,
			assetId: volBgId,
			expectedRevision: bgBefore.revision,
			instruction: '增加灯火',
			count: 2,
		})
		expect(regenBg.status).toBe('candidates')
		if (regenBg.status !== 'candidates') throw new Error('expected candidates')
		expect(regenBg.candidates).toHaveLength(4)
		const pending = await call('editor.pendingResults', { workId: workB })
		expect(pending.results).toHaveLength(1)
		const selected = await call('editor.selectImage', {
			workId: workB,
			assetId: volBgId,
			expectedRevision: bgBefore.revision,
			candidateId: regenBg.candidates[1].id,
		})
		expect(selected.revision).not.toBe(bgBefore.revision)
		expect(project.store.getAsset(workB, volBgId)?.revision).toBe(2)
		expect(
			(await call('editor.pendingResults', { workId: workB })).results,
		).toEqual([])
		const updatedBytes = await project.readFile(volBgPath)
		const { channels } = await sharp(updatedBytes).stats()
		expect(channels[2].mean).toBeGreaterThan(channels[0].mean)
		expect(createHash('sha256').update(updatedBytes).digest('hex')).toBe(
			project.store.getAsset(workB, volBgId)?.currentContent?.contentId,
		)

		// Single-candidate regenerateImage applies directly on work-scope character sprite
		const charBefore = await call('editor.imageRevision', {
			workId: workB,
			assetId: workCharId,
		})
		const regenChar = await call('editor.regenerateImage', {
			workId: workB,
			assetId: workCharId,
			expectedRevision: charBefore.revision,
			instruction: '更清爽',
			count: 1,
		})
		expect(regenChar.status).toBe('applied')
		if (regenChar.status === 'applied')
			expect(regenChar.revision).not.toBe(charBefore.revision)
		expect(project.store.getAsset(workB, workCharId)?.revision).toBe(2)
	} finally {
		await runtime.shutdown()
		project.close()
		vi.unstubAllEnvs()
		await rm(root, { recursive: true, force: true })
	}
})

it('editor.proposeMarks 生成标记提案并经由决策通道批准、拒绝、幂等与过期校验', () =>
	replayScenario(async (h, p) => {
		const workFile = projectFiles.work(volumeId, workId)
		const existingDoc = await p.read(workFile)
		await p.write(workFile, {
			...existingDoc,
			settings: {
				...existingDoc.settings,
				customMarks: { letter: { css: 'color: navy;', perChar: false } },
			},
		})

		// Reserved built-in mark names are rejected
		await expect(
			h.call('editor.proposeMarks', {
				workId,
				chapterId,
				marks: [{ name: 'em', css: 'color: red;', perChar: false }],
			}),
		).rejects.toMatchObject({ code: 'proposal_conflict' })

		// Already-registered marks are filtered; duplicates deduplicated
		const proposed = await h.call('editor.proposeMarks', {
			workId,
			chapterId,
			marks: [
				{ name: 'glow', css: 'color: #ffa;', perChar: true },
				{ name: 'glow', css: 'color: red;', perChar: false },
				{ name: 'letter', css: 'color: green;', perChar: false },
				{ name: 'fade', css: 'opacity: 0.7;', perChar: false },
			],
			reason: '用于高亮与渐隐演出',
		})
		expect(proposed.markSuggestions).toEqual([
			{
				id: expect.any(String),
				name: 'glow',
				css: 'color: #ffa;',
				perChar: true,
			},
			{
				id: expect.any(String),
				name: 'fade',
				css: 'opacity: 0.7;',
				perChar: false,
			},
		])
		expect(proposed.decisionRef.decisionKind).toBe('propose_marks')
		expect(proposed.decisionRef.allowedActions).toEqual(['approve', 'reject'])

		// Single authoritative crew_item with decisionRef (no duplicate custom-mark items)
		const open = await h.call('crew.items', { workId, status: 'open' })
		const markItems = open.items.filter(
			(i) => i.itemId === proposed.itemId || i.sourceKind === 'custom-mark',
		)
		expect(markItems).toHaveLength(1)
		expect(markItems[0].decisionRef).toEqual(proposed.decisionRef)
		expect((await p.read(workFile)).settings.customMarks).not.toHaveProperty(
			'glow',
		)

		// Stale revision rejected
		await expect(
			h.call('session.proposal.resolve', {
				...bindDecision(proposed.decisionRef),
				expectedRevision: Number(proposed.decisionRef.resultRevision) + 99,
			}),
		).rejects.toMatchObject({ code: 'proposal_conflict' })

		// Approve via decision channel
		const decisionInput = bindDecision(proposed.decisionRef)
		const approved = await h.call('session.proposal.resolve', decisionInput)
		expect(approved.receipt.status).toBe('executed')
		expect(approved.receipt.writes).toEqual([
			expect.objectContaining({ kind: 'work', id: workId }),
		])
		// Idempotent replay with same decisionId
		const replayed = await h.call('session.proposal.resolve', decisionInput)
		expect(replayed.receipt.status).toBe('executed')
		expect((await p.read(workFile)).settings.customMarks).toEqual({
			letter: { css: 'color: navy;', perChar: false },
			glow: { css: 'color: #ffa;', perChar: true },
			fade: { css: 'opacity: 0.7;', perChar: false },
		})
		expect(pendingMarks(p as never, { workId, chapterId })).toEqual([])
		expect(
			(await h.call('crew.items', { workId, status: 'open' })).items.filter(
				(i) => i.itemId === proposed.itemId,
			),
		).toEqual([])

		// Accepted mark compiles cleanly through script draft preview & apply
		const editPut = await h.call('crew.draft.put', {
			workId,
			kind: 'script',
			ownerId: chapterId,
			baseRevision: p.store.getChapter(workId, chapterId)?.revision ?? 0,
			content: {
				edits: [
					{
						sceneId,
						edit: {
							kind: 'text',
							lineId: 'aaaa',
							previous: ': 灯下，雨声渐远。',
							next: ': {glow}灯{/glow}下，雨声渐远。',
						},
					},
				],
			},
		})
		const scriptImpact = await h.call('editor.previewImpact', {
			workId,
			draftId: editPut.draft.draftId,
		})
		await h.call('editor.applyDraft', {
			workId,
			draftId: editPut.draft.draftId,
			impactRef: scriptImpact.impactRef,
		})
		expect(
			(await p.readFile(projectFiles.scene(ref, sceneId))).toString(),
		).toContain('{glow}灯{/glow}')

		// Reject path clears pending suggestions without touching customMarks
		const rejectedProp = await h.call('editor.proposeMarks', {
			workId,
			chapterId,
			marks: [{ name: 'shake', css: 'letter-spacing: 2px;', perChar: true }],
		})
		const rejected = await h.call('session.proposal.resolve', {
			...bindDecision(rejectedProp.decisionRef),
			decision: 'reject',
		})
		expect(rejected.receipt.status).toBe('rejected')
		expect(rejected.receipt.writes).toEqual([])
		expect((await p.read(workFile)).settings.customMarks).not.toHaveProperty(
			'shake',
		)
		expect(pendingMarks(p as never, { workId, chapterId })).toEqual([])
	}))

it('editor.proposeMarks 与 editor.resolveMark 同步状态，接受后关闭对应提案事项', async () => {
	const root = await mkdtemp(join(tmpdir(), 'novelive-v8-64-marks-'))
	vi.stubEnv('NL_REPLAY', 'strict')
	const chRef = { volumeId, workId, chapterId }
	const project = await DomainProject.create(join(root, 'project'), {
		...series,
		formatVersion,
		volumeIds: [volumeId],
	})
	const runtime = createCreatorRuntime({
		dataDir: join(root, 'data'),
		generation: 1,
		cipher: createTestCipher(),
		keychainAvailable: true,
	})
	const call = <K extends Command>(name: K, input: CommandInput<K>) =>
		runtime.registry.run(name, input, signal) as Promise<CommandOutput<K>>
	try {
		await project.write(projectFiles.volume(volumeId), {
			...volume,
			formatVersion,
			volumeId,
			workIds: [workId],
		})
		await project.write(projectFiles.work(volumeId, workId), {
			...work,
			formatVersion,
			workId,
			chapterIds: [chapterId],
		})
		await project.write(projectFiles.chapter(chRef), {
			formatVersion,
			chapterId,
			title: '第一章',
			sceneIds: [sceneId],
			paragraphIds: ['p0001'],
			cg: [],
		})
		await project.writeFile(
			projectFiles.scene(chRef, sceneId),
			'scene 庭院\nsource p0001-p0001\n\n: 灯下，雨声渐远。 #aaaa\n',
		)
		await project.writeFile(
			projectFiles.chapterText(chapterId),
			'灯下，雨声渐远。',
		)
		project.store.upsertWork({ workId, volumeId, title: work.title })
		project.store.upsertChapter({
			...chRef,
			title: '第一章',
			seq: 1,
			status: 'published',
			published: true,
		})
		await mkdir(join(root, 'data', 'projects'), { recursive: true })
		await writeFile(join(root, 'data', 'projects', workId), project.root)

		const proposed = await call('editor.proposeMarks', {
			workId,
			chapterId,
			marks: [{ name: 'spark', css: 'color: gold;', perChar: true }],
		})
		const opened = await call('editor.open', { workId, chapterId })
		expect(opened.chapter.markSuggestions).toEqual(proposed.markSuggestions)
		const after = await call('editor.resolveMark', {
			workId,
			chapterId,
			editorId: opened.editorId,
			expectedRevision: opened.chapter.revision,
			suggestionId: proposed.markSuggestions[0].id,
			decision: 'accept',
		})
		expect(after.markSuggestions).toEqual([])
		expect(
			(await project.read(projectFiles.work(volumeId, workId))).settings
				.customMarks,
		).toEqual({ spark: { css: 'color: gold;', perChar: true } })
		expect(
			(await call('crew.items', { workId, status: 'open' })).items,
		).toEqual([])
		expect(project.store.getProposal(proposed.proposalId)?.status).toBe(
			'approved',
		)
	} finally {
		await runtime.shutdown()
		project.close()
		vi.unstubAllEnvs()
		await rm(root, { recursive: true, force: true })
	}
})

it('插图取舍事项支持在原会话口头「确认」，沿用已有草稿或默认态写入并关单', async () => {
	// Case A: 存在插图草稿时口头确认沿用草稿中的取舍、分类与说明
	await replayScenario(async (h, p) => {
		const ids = ['illu-bay', 'illu-ornament']
		for (const id of ids) {
			p.store.upsertAsset({
				workId,
				assetId: id,
				kind: 'illustration',
				scopeLevel: 'work',
				scopeId: workId,
				filePath: `source/imports/illustrations/${id}.webp`,
				status: 'drawn',
				metadata: { illustrationId: id, selected: true },
			})
		}
		await h.call('crew.start', { workId })
		await h.idle()
		const outlineItem = await h.item(workId)
		const { baseRevisions } = await h.call('workflow.outline.get', { workId })
		await h.call(
			'session.proposal.resolve',
			bindDecision(outlineItem.decisionRef, { baseRevisions }),
		)
		await h.idle()
		const illuItem = await h.item(workId)
		expect(illuItem.decisionRef.decisionKind).toBe('screen_illustrations')
		const draftKey = {
			workId,
			kind: 'review' as const,
			ownerId: 'illustrations',
			baseRevision: illuItem.decisionRef.resultRevision,
			partId: illuItem.partId,
		}
		await h.call('crew.draft.put', {
			...draftKey,
			content: {
				illustrations: [
					{
						illustrationId: 'illu-bay',
						selected: true,
						category: '地点',
						note: '海湾与灯塔',
					},
					{
						illustrationId: 'illu-ornament',
						selected: false,
						category: '装饰',
						note: '扉页花纹',
					},
				],
			},
		})
		await h.call('crew.stop', { workId })
		const sessionId =
			illuItem.sessionId ??
			p.store.getProposal(illuItem.decisionRef.proposalId)?.sessionId
		if (!sessionId) throw new Error('缺少插图事项对应会话')
		await h.call('session.send', {
			workId,
			sessionId,
			text: '确认',
			decisionRef: illuItem.decisionRef,
		})
		await h.idle()
		const itemAfter = await h.call('crew.item', {
			workId,
			itemId: illuItem.itemId,
		})
		expect(itemAfter.status).toBe('resolved')
		const saved = (
			await h.call('canvas.get', { workId, kind: 'illustrations' })
		).illustrations
		expect(saved).toMatchObject([
			{
				illustrationId: 'illu-bay',
				keep: true,
				category: '地点',
				note: '海湾与灯塔',
				use: '制作参考',
				screenedBy: 'user',
			},
			{
				illustrationId: 'illu-ornament',
				keep: false,
				category: '装饰',
				note: '扉页花纹',
				use: '不采用',
				screenedBy: 'user',
			},
		])
		expect((await h.call('crew.draft.get', draftKey)).draft).toBeNull()
	})

	// Case B: 无草稿时口头确认沿用当前候选默认态并关单
	await replayScenario(async (h, p) => {
		p.store.upsertAsset({
			workId,
			assetId: 'illu-default',
			kind: 'illustration',
			scopeLevel: 'work',
			scopeId: workId,
			filePath: 'source/imports/illustrations/illu-default.webp',
			status: 'drawn',
			metadata: {
				illustrationId: 'illu-default',
				selected: true,
				category: '角色参考',
				note: '原书彩色立绘',
			},
		})
		await h.call('crew.start', { workId })
		await h.idle()
		const outlineItem = await h.item(workId)
		const { baseRevisions } = await h.call('workflow.outline.get', { workId })
		await h.call(
			'session.proposal.resolve',
			bindDecision(outlineItem.decisionRef, { baseRevisions }),
		)
		await h.idle()
		const illuItem = await h.item(workId)
		expect(illuItem.decisionRef.decisionKind).toBe('screen_illustrations')
		await h.call('crew.stop', { workId })
		const sessionId =
			illuItem.sessionId ??
			p.store.getProposal(illuItem.decisionRef.proposalId)?.sessionId
		if (!sessionId) throw new Error('缺少插图事项对应会话')
		await h.call('session.send', {
			workId,
			sessionId,
			text: '确认',
			decisionRef: illuItem.decisionRef,
		})
		await h.idle()
		expect(
			(await h.call('crew.item', { workId, itemId: illuItem.itemId })).status,
		).toBe('resolved')
		expect(
			(await h.call('canvas.get', { workId, kind: 'illustrations' }))
				.illustrations?.[0],
		).toMatchObject({
			illustrationId: 'illu-default',
			keep: true,
			category: '角色参考',
			note: '原书彩色立绘',
			screenedBy: 'user',
		})
	})
})

it('造型回看采用新基准图并重画列出范围时，先标过期升版本再冻结批次依据，重画正常产出候选且保留 stale 校验', () =>
	replayScenario(
		async (h, p) => {
			await adoptStyledCharacter(h, p, 'alice/casual/neutral', 'red', 'alice')
			const styleRef =
				p.store.getAsset(workId, 'main_visual')?.currentContent ?? undefined
			const baseRef =
				p.store.getAsset(workId, 'alice/casual/neutral')?.currentContent ??
				undefined
			const happyReg = await registerPainterCandidate(p, {
				workId,
				volumeId,
				assetId: 'alice/casual/happy',
				kind: 'expression',
				baseAssetId: 'alice/casual/neutral',
				baseRef,
				styleRef,
				depicts: { characters: ['alice'] },
				metadata: { characterId: 'alice', outfitId: 'casual' },
				imageData: await picture('green'),
			})
			await adoptFormalAssetCandidate(p, {
				workId,
				volumeId,
				assetId: 'alice/casual/happy',
				candidateId: happyReg.candidate.candidateId,
				targetRevision: happyReg.asset.revision,
				depicts: { characters: ['alice'] },
				metadata: { characterId: 'alice', outfitId: 'casual', styleRef },
			})
			const happyBefore =
				p.store.getAsset(workId, 'alice/casual/happy')?.revision ?? 0
			expect(happyBefore).toBeGreaterThan(0)

			// 注册新造型候选并在回看页选择「重画列出范围」
			const baseAsset = p.store.getAsset(workId, 'alice/casual/neutral')
			if (!baseAsset) throw new Error('缺少基础造型')
			const nextBaseImage = await sharp({
				create: {
					width: 1024,
					height: 1536,
					channels: 4,
					background: '#00000000',
				},
			})
				.composite([
					{
						input: {
							create: {
								width: 512,
								height: 1228,
								channels: 4,
								background: '#2255aa',
							},
						},
						gravity: 'south',
					},
				])
				.png()
				.toBuffer()
			const nextLook = await registerPainterCandidate(p, {
				workId,
				volumeId,
				assetId: 'alice/casual/neutral',
				kind: 'character',
				styleRef,
				depicts: { characters: ['alice'] },
				metadata: { characterId: 'alice', outfitId: 'casual' },
				imageData: nextBaseImage,
			})
			const { draft } = await h.call('crew.draft.put', {
				workId,
				kind: 'review',
				ownerId: 'alice/casual/neutral',
				baseRevision: nextLook.asset.revision,
				content: {
					visual: {
						assetId: 'alice/casual/neutral',
						candidateId: nextLook.candidate.candidateId,
					},
				},
			})
			const impact = await h.call('workflow.stage.preview', {
				workId,
				draftId: draft.draftId,
			})
			expect(impact.assetIds).toContain('alice/casual/happy')
			const applied = await h.call('workflow.stage.apply', {
				workId,
				draftId: draft.draftId,
				impactRef: impact.impactRef,
				redraw: true,
			})
			expect(applied.batchIds).toHaveLength(1)
			const happyAfterCommit =
				p.store.getAsset(workId, 'alice/casual/happy')?.revision ?? 0
			expect(happyAfterCommit).toBe(happyBefore + 1)
			const queuedBatch = await h.call('crew.rework.get', {
				workId,
				batchId: applied.batchIds[0],
			})
			expect(queuedBatch.targets[0].inputRef.assetRevision).toBe(
				happyAfterCommit,
			)
			await h.idle()
			const finished = await h.call('crew.rework.get', {
				workId,
				batchId: applied.batchIds[0],
			})
			expect(finished.status, JSON.stringify(finished)).toBe('success')
			expect(finished.targets[0]).toMatchObject({
				targetId: 'alice/casual/happy',
				status: 'success',
			})
			expect(finished.targets[0].candidateIds).toHaveLength(1)

			// 不放松 stale 校验：外部在批次冻结后又修改资产版本时，仍必须判为 stale
			await h.call('crew.stop', { workId })
			const stalePreview = await h.call('crew.rework.preview', {
				workId,
				actionKind: 'batch_redraw',
				targets: ['alice/casual/happy'],
				reason: '验证外部修订触发 stale',
			})
			const stalePropose = await h.call('crew.rework.propose', {
				workId,
				actionKind: 'batch_redraw',
				targets: ['alice/casual/happy'],
				reason: '验证外部修订触发 stale',
				previewRef: stalePreview.previewRef,
				start: true,
			})
			if (!stalePropose.batchId) throw new Error('未建立批次')
			p.store.updateAssetStatus(workId, 'alice/casual/happy', 'stale', {
				bumpRevision: true,
			})
			await h.call('crew.resume', { workId })
			await h.idle()
			const staleResult = await h.call('crew.rework.get', {
				workId,
				batchId: stalePropose.batchId,
			})
			expect(staleResult.status).toBe('stale')
			expect(staleResult.targets[0].status).toBe('stale')
		},
		(p, _, mode) => ({
			imageEngine: artTransport(p, mode, () => 'draw', undefined, true)
				.imageEngine,
			offlineTurn: (_, raw) => {
				const last = JSON.parse(raw).messages.at(-1)
				if (last?.role === 'tool') return textSse('已完成重画。')
				return kernelSse('art_paint', {
					assetId: 'alice/casual/happy',
					kind: 'expression',
					characterId: 'alice',
					baseAssetId: 'alice/casual/neutral',
					subject: '爱丽丝微笑表情',
					pose: '正面半身立绘',
					mood: '温暖明快',
				})
			},
		}),
	))
