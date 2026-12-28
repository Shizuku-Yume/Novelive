import { formatVersion, projectFiles } from '@novelive/format/model'
import { direct, emptyStage, toPlaybackBeats } from '@novelive/format/playback'
import { compileEditorScript } from '@novelive/format/script'
import sharp from 'sharp'
import { assert, expect, it } from 'vitest'
import { ConcurrentAssetPool } from '../../../packages/creator/src/crew'
import { createArtDirectTool } from '../../../packages/creator/src/crew/tools/art/direct'
import { createArtInspectTool } from '../../../packages/creator/src/crew/tools/art/inspect'
import { createArtPaintTool } from '../../../packages/creator/src/crew/tools/art/paint'
import { screenDraft } from '../../../packages/creator/src/crew/tools/art/screening'
import type { PlannedAssetInputItem } from '../../../packages/creator/src/crew/tools/art/types'
import { collectPendingChapterAssets } from '../../../packages/creator/src/crew/workflow/steps/helpers'
import { executeAssetBatch } from '../../../packages/creator/src/crew/workflow/steps/paint'
import type {
	StepExecutionContext,
	StepRunRoleTurnInput,
} from '../../../packages/creator/src/crew/workflow/steps/types'
import type { DomainProject } from '../../../packages/creator/src/domain'
import { readSceneScript } from '../../../packages/creator/src/domain/script'
import { type Harness, replayScenario } from '../../fixtures/crew-decisions'
import {
	adoptStyledCharacter,
	chapterId,
	ref,
	scene,
	sceneId,
	upload,
	volumeId,
	workId,
} from '../../fixtures/v8-k6'

const scope = { level: 'work' as const, workId, volumeId }
const neutral = 'rin/coat/neutral'
const wary = 'rin/coat/wary'
const raised = 'rin/coat/raised'
const gesture = (id: string, description: string, base = neutral) => ({
	id,
	kind: 'expression' as const,
	pose: true,
	base,
	name: '小凛·动作',
	description,
})

async function preparePose(h: Harness, project: DomainProject) {
	await project.write(projectFiles.character(scope, 'rin'), {
		formatVersion,
		entries: [
			{
				id: 'rin',
				name: '小凛',
				aliases: [],
				major: true,
				status: 'confirmed',
				costumes: [
					{ id: 'coat', description: '风衣' },
					{ id: 'dress', description: '长裙' },
				],
			},
		],
	})
	const chapter = await project.read(projectFiles.chapter(ref))
	await project.write(projectFiles.chapter(ref), {
		...chapter,
		sceneIds: [sceneId],
	})
	await scene(
		project,
		': 她来了。 #a001\n: 抬起手。 #a002\n: 稍等。 #a003\n: 她放下手。 #a004',
	)
	await adoptStyledCharacter(h, project, neutral, 'blue', 'rin')
	const base = await upload(h, wary, 'teal', 0, 'expression')
	const director = createArtDirectTool({
		project,
		workId,
		volumeId,
		role: 'director',
		sessionId: 'stage',
	})
	const plan = (...newAssets: PlannedAssetInputItem[]) =>
		director.execute('direct', {
			chapterId,
			summary: '抬手示意。',
			scenes: [
				{
					sceneId,
					newAssets,
					replaceScene: true,
					directives: [
						{ op: 'show', atLineId: '', asset: wary, slot: 'left' },
						...newAssets.map(({ id }) => ({
							op: 'face' as const,
							atLineId: 'a002',
							asset: id,
						})),
						{ op: 'face', atLineId: 'a004', asset: wary },
					],
				},
			],
		})
	return { chapter, base, director, plan }
}

it.each([true, false])('姿势退回后照原图重画，复审通过：%s', (approved) =>
	replayScenario(async (h, project) => {
		const { chapter, base, plan } = await preparePose(h, project)
		const action = gesture(raised, '抬起右手', wary)
		const orphan = 'rin/dress/wary'
		await upload(h, orphan, 'green', 0, 'expression')
		const missing = await plan(gesture('rin/dress/raised', '抬手', orphan))
		expect(missing.isError).toBe(true)
		expect(JSON.stringify(missing.content)).toContain('常态立绘')
		expect((await plan(gesture('guest/coat/stop', '伸手'))).isError).toBe(true)
		expect((await plan({ ...action, base: 'rin/dress/neutral' })).isError).toBe(
			true,
		)
		const keep = '右手拇指仍压住纸角'
		const change = '纸片由右手转到左手，右手空着'
		const planned = await plan({
			...action,
			continuity: { atLineId: 'a002', actors: [{ characterId: 'rin', keep }] },
		})
		expect(
			planned.details?.plannedAssetIds,
			JSON.stringify(planned.content),
		).toEqual([raised])
		const revised = await plan({
			...action,
			continuity: {
				atLineId: 'a002',
				actors: [{ characterId: 'rin', change }],
			},
		})
		expect(
			revised.details?.plannedAssetIds,
			JSON.stringify(revised.content),
		).toEqual([])
		expect(
			(
				await plan(
					gesture('rin/coat/out', '伸手'),
					gesture('rin/coat/fold', '抱臂'),
				)
			).isError,
		).toBe(true)
		const record = project.store.getChapter(workId, chapterId)
		assert(record)
		const tasks = await collectPendingChapterAssets(
			project,
			workId,
			record,
			false,
		)
		expect(tasks.map((task) => task.assetId)).toEqual([raised])
		const size = { width: 100, height: 150 }
		const bytes = await sharp({
			create: { ...size, channels: 4, background: '#00000000' },
		})
			.composite([
				{
					left: 20,
					top: 15,
					input: {
						create: { width: 60, height: 135, channels: 4, background: 'blue' },
					},
				},
			])
			.png()
			.toBuffer()
		const prompts: string[] = []
		const refs: Buffer[] = []
		const reviews: string[] = []
		let versionId: string | undefined
		const ctx = {
			project,
			assetPool: new ConcurrentAssetPool(1),
			options: {},
			async runRoleTurn({
				session,
				prompt,
				paintAssetId,
			}: StepRunRoleTurnInput) {
				const context = {
					project,
					workId,
					volumeId,
					sessionId: session.sessionId,
					role: session.role,
				}
				if (paintAssetId) {
					const result = await createArtPaintTool({
						...context,
						paintAssetId,
						targetDimensions: { portrait: size },
						imageEngine: {
							async renderImage(req) {
								prompts.push(req.prompt)
								refs.push(req.references[0].bytes)
								return { bytes }
							},
						},
					}).execute('paint', {
						assetId: raised,
						kind: 'expression',
						subject: '小凛',
						pose: action.description,
						mood: '平静',
						baseAssetId: 'rin/dress/neutral',
					})
					versionId = result.details?.versionId
					if (!versionId) throw new Error(JSON.stringify(result.content))
				} else {
					reviews.push(typeof prompt === 'string' ? prompt : prompt.text)
					const pass = { pass: true, reason: '一致' }
					const reject = reviews.length === 1 || !approved
					const result = await createArtInspectTool(context).execute('review', {
						assetId: raised,
						versionId,
						verdict: reject ? 'reject' : 'pass',
						scores: {
							identity: 1,
							anchors: 1,
							description: reject ? 0 : 1,
							style: 1,
							artifacts: 1,
						},
						styleItems: {
							lineWeight: pass,
							skin: pass,
							shadowDepth: pass,
							fragmentTexture: pass,
						},
						failedChecks: reject ? ['description'] : [],
						feedback: reject ? '手抬得再高一点。' : '动作清楚。',
					})
					project.store.appendSessionEntry({
						sessionId: session.sessionId,
						kind: 'tool',
						actor: 'art_supervisor',
						content: {
							message: {
								...result,
								role: 'toolResult',
								toolName: 'art_inspect',
							},
						},
					})
				}
				return { reused: false, session }
			},
		} as unknown as StepExecutionContext
		const result = await executeAssetBatch(ctx, {
			workId,
			volumeId,
			tasks,
			maxRetries: 1,
			inspectEnabled: true,
		})
		expect(
			result.approvedAssetIds,
			JSON.stringify(result.orderedResults),
		).toEqual(approved ? [raised] : [])
		assert(base.currentContent)
		const original = await project.readFile(base.currentContent.path)
		expect(refs).toEqual([original, original])
		expect(reviews).toHaveLength(2)
		for (const prompt of reviews) {
			expect(prompt).not.toContain(keep)
			expect(prompt).toContain(change)
			expect(prompt).toContain(`从 ${wary} 切入`)
			expect(prompt).toContain('手指和道具')
			expect(prompt).not.toContain('只看表情')
		}
		for (const prompt of prompts) {
			expect(prompt).toContain(action.description)
			expect(prompt).not.toContain(keep)
			expect(prompt).toContain(change)
			expect(prompt).not.toContain('Edit only the brows')
		}
		expect(project.store.getAsset(workId, raised)?.metadata.pose).toBe(true)
		if (!approved) {
			expect(result.placeholderAssetIds).toEqual([raised])
			const fallback = project.store.getAsset(workId, raised)
			assert(fallback?.currentContent)
			expect(await project.readFile(fallback.currentContent.path)).toEqual(
				original,
			)
			const plannedOutfit = await plan(
				{
					id: 'rin/dress/neutral',
					kind: 'character',
					name: '小凛·长裙',
					description: '穿着长裙站立',
				},
				gesture('rin/dress/raised', '抬手', orphan),
			)
			expect(plannedOutfit.details?.plannedAssetIds).toEqual([
				'rin/dress/neutral',
				'rin/dress/raised',
			])
			return
		}
		const { source } = await readSceneScript(project, ref, sceneId)
		const { entries } = await project.read(projectFiles.assetRegistry(scope))
		const compiled = compileEditorScript([{ sceneId, nvs: source }], {
			assets: entries,
			paragraphIds: chapter.paragraphIds,
			speakers: [],
		})
		let stage = emptyStage()
		const sprites = toPlaybackBeats(chapterId, compiled, {}).map((beat) => {
			for (const op of beat.actions) stage = direct(stage, op)
			return stage.sprites
		})
		expect(sprites.map((s) => s.left?.assetId)).toEqual([
			wary,
			raised,
			raised,
			wary,
		])
		expect(sprites[1]).toEqual({
			left: { ...sprites[0].left, assetId: raised },
		})
		expect(sprites[3]).toEqual(sprites[0])
		const check = (id: string) =>
			screenDraft(
				{
					workId,
					chapterId,
					speakerNames: { rin: '小凛' },
					customMarks: [],
					paragraphIds: chapter.paragraphIds,
					registry: { formatVersion, entries },
					scenes: [
						{
							sceneId,
							nvs: `scene 等待\nsource p0001-p0001\n\n@show ${neutral} left\n: 雨停了。 #a001\n@face ${id}\nrin: 等等。 #a002\n`,
						},
					],
				},
				project,
			).findings.some((finding) => finding.kind === 'reaction')
		expect(check(wary)).toBe(true)
		expect(check(raised)).toBe(false)

		const folded = gesture('rin/coat/fold', '抱臂')
		expect((await plan({ ...folded, base: raised })).isError).toBe(true)
		const next = await plan({ ...folded, base: undefined })
		expect(next.details?.plannedAssetIds).toEqual([folded.id])
		expect(project.store.getAsset(workId, folded.id)?.baseAssetId).toBe(neutral)
		expect((await plan(action)).details?.plannedAssetIds).toEqual([])
		expect((await plan(gesture('rin/coat/reach', '伸手'))).isError).toBe(true)
	}),
)

it('别章待绘的常态立绘须在本章实际安排，不能只靠一张已画的表情', () =>
	replayScenario(async (h, project) => {
		const { director, plan } = await preparePose(h, project)
		const orphan = 'rin/dress/wary'
		await upload(h, orphan, 'green', 0, 'expression')
		project.store.upsertAsset({
			workId,
			assetId: 'rin/dress/neutral',
			kind: 'character',
			status: 'pending',
			scopeLevel: 'work',
			scopeId: workId,
			filePath: 'assets/rin/dress/neutral.webp',
			metadata: { chapterId: 'ch0002', characterId: 'rin' },
		})
		const unseen = await plan(gesture('rin/dress/raised', '抬手', orphan))
		expect(unseen.isError).toBe(true)
		expect(JSON.stringify(unseen.content)).toContain('常态立绘')
		expect(project.store.getAsset(workId, 'rin/dress/raised')).toBeUndefined()
		const record = project.store.getChapter(workId, chapterId)
		assert(record)

		// 前一场已明确安排旧章待绘的站姿，另一场才可用同套已画的表情作底图。
		const first = 'caa10001'
		await project.write(projectFiles.chapter(ref), {
			...(await project.read(projectFiles.chapter(ref))),
			sceneIds: [first, sceneId],
		})
		await project.writeFile(
			projectFiles.scene(ref, first),
			'scene 到来\nsource p0001-p0001\n\n: 她在门口。 #c001\n',
		)
		const before = await director.execute('direct', {
			chapterId,
			summary: '先穿长裙出场。',
			scenes: [
				{
					sceneId: first,
					directives: [
						{
							op: 'show',
							atLineId: '',
							asset: 'rin/dress/neutral',
							slot: 'left',
						},
					],
				},
			],
		})
		expect(before.isError, JSON.stringify(before.content)).not.toBe(true)
		const linked = await plan(gesture('rin/dress/raised', '抬手', orphan))
		expect(
			linked.details?.plannedAssetIds,
			JSON.stringify(linked.content),
		).toEqual(['rin/dress/raised'])
		expect(
			(await collectPendingChapterAssets(project, workId, record, false)).map(
				(a) => a.assetId,
			),
		).toContain('rin/dress/neutral')
	}))
