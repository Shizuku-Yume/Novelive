import { join } from 'node:path'
import { assert, expect, it } from 'vitest'
import { toolActivity } from '../../../packages/creator/src/app/handlers/tool-activity'
import { createAssetsAdoptTool } from '../../../packages/creator/src/crew/tools/art/adopt'
import { createArtInspectTool } from '../../../packages/creator/src/crew/tools/art/inspect'
import { recordInspectionRejection } from '../../../packages/creator/src/crew/workflow/asset-pool/adoption'
import {
	adoptFormalAssetCandidate,
	getAssetCandidate,
	registerPainterCandidate,
	rejectCandidateByUser,
	replaceAssetWithLocalUpload,
} from '../../../packages/creator/src/domain/assets'
import {
	publishChapter,
	snapshot,
} from '../../../packages/creator/src/domain/publication'
import { withAssetWriteLock } from '../../../packages/creator/src/domain/script'
import { crewHarness, makeProject } from '../../fixtures/crew-decisions'
import { kernelSse } from '../../fixtures/kernel-sse'
import { tempdir } from '../../fixtures/tempdir'
import {
	chapterId,
	pending,
	picture,
	ref,
	scene,
	volumeId,
	workId,
} from '../../fixtures/v8-k6'

const assetId = 'cg-gate'
const target = { assetId, workId, volumeId }
async function fixture() {
	const root = await tempdir('candidate-outcome-')
	const project = await makeProject(join(root, 'book'))
	pending(project, assetId)
	const { candidate } = await registerPainterCandidate(project, {
		...target,
		kind: 'cg',
		imageData: await picture('teal'),
	})
	const { candidateId } = candidate
	const ctx = { workId, volumeId, project, sessionId: 'review' }
	const adopt = createAssetsAdoptTool({
		...ctx,
		role: 'producer',
		async adoptCandidate() {
			throw new Error('不应写入正式素材')
		},
	})
	const inspect = createArtInspectTool({ ...ctx, role: 'art_supervisor' })
	const pass = { pass: true, reason: '符合' }
	const review = {
		assetId,
		versionId: candidateId,
		verdict: 'reject' as const,
		feedback: '重画石桥',
		failedChecks: [],
		scores: { identity: 1, anchors: 1, description: 1, style: 1, artifacts: 1 },
		styleItems: {
			lineWeight: pass,
			skin: pass,
			shadowDepth: pass,
			fragmentTexture: pass,
		},
	}
	return {
		root,
		project,
		candidateId,
		adopt,
		inspect,
		review,
		[Symbol.dispose]() {
			project.close()
		},
	}
}
const presentation = {
	toolName: 'assets_adopt',
	toolCallId: 'choose',
	status: 'success' as const,
}

it('采用后放弃、驳回和流程补记意见均不改正式图，也不报告已换图或已退回', async () => {
	using f = await fixture()
	const { project, candidateId, adopt, inspect, review } = f
	await adoptFormalAssetCandidate(project, {
		...target,
		candidateId,
		actor: 'user',
	})
	const before = project.store.getAsset(workId, assetId)
	for (const discard of [true, false]) {
		const args = { assetId, candidateId, discard }
		const result = await adopt.execute('choose', args)
		expect(result.details).toMatchObject({
			outcome: 'unchanged',
			changed: false,
		})
		const card = adopt.present(args, result, presentation)
		const activity = toolActivity(
			project,
			workId,
			adopt.name,
			{ ...result.details },
			String,
		)
		for (const text of [
			JSON.stringify(result.content),
			card.summary,
			activity?.title,
		]) {
			expect(text).toContain('未改动')
			expect(text).not.toMatch(/已放弃|已换上|已更新/u)
		}
	}
	const rejected = await inspect.execute('review', review)
	expect(rejected.isError).toBe(true)
	expect(rejected.details?.changed).toBe(false)
	expect(inspect.present(review, rejected, presentation).status).toBe('error')
	expect(
		toolActivity(project, workId, inspect.name, { ...rejected.details }, String)
			?.title,
	).not.toContain('退回')
	await recordInspectionRejection({
		project,
		workId,
		task: { assetId, kind: 'cg' },
		versionId: candidateId,
		feedback: review.feedback,
	})
	expect(project.store.getAsset(workId, assetId)).toEqual(before)
	expect(getAssetCandidate(project, candidateId)?.state).toBe('adopted')
})

it('上传替换已采用的图后，放弃操作不把历史候选当作当前素材', async () => {
	using f = await fixture()
	const { project, candidateId, adopt } = f
	const original = await adoptFormalAssetCandidate(project, {
		...target,
		candidateId,
		actor: 'user',
	})
	const replacement = await replaceAssetWithLocalUpload(project, {
		...target,
		kind: 'cg',
		actor: 'user',
		targetRevision: original.revision,
		imageData: await picture('gold'),
	})
	expect(replacement.currentContent.contentId).not.toBe(
		original.currentContent.contentId,
	)
	for (const args of [
		{ assetId, discard: true },
		{ assetId, candidateId, discard: true },
		{ assetId },
	]) {
		const result = await adopt.execute('discard', args)
		expect(result.details).toMatchObject({
			outcome: 'unchanged',
			changed: false,
		})
		if (args.discard && !args.candidateId) {
			expect(result.isError).toBe(true)
			expect(result.details?.versionId).toBeUndefined()
		}
		const card = adopt.present(args, result, presentation)
		const activity = toolActivity(
			project,
			workId,
			adopt.name,
			{ ...result.details },
			String,
		)
		for (const text of [
			JSON.stringify(result.content),
			card.summary,
			activity?.title,
		]) {
			expect(text).toContain('待选')
			expect(text).not.toMatch(/正在使用|已放弃|已换上/u)
		}
	}
	expect(project.store.getAsset(workId, assetId)?.currentContent).toEqual(
		replacement.currentContent,
	)
	expect(getAssetCandidate(project, candidateId)?.state).toBe('adopted')
})

it('放弃待选图后重试不再写入，也不把已放弃的图自动转正', async () => {
	using f = await fixture()
	const { adopt, project, candidateId } = f
	const args = { assetId, candidateId, discard: true }
	const result = await adopt.execute('choose', args)
	expect(result.details).toMatchObject({ changed: true, outcome: 'discarded' })
	expect(adopt.present(args, result, presentation).summary).toContain('已放弃')
	expect(
		toolActivity(project, workId, adopt.name, { ...result.details }, String)
			?.title,
	).toContain('已放弃')
	expect((await adopt.execute('again', args)).details?.changed).toBe(false)
	expect((await adopt.execute('implicit', { assetId })).isError).toBe(true)
	expect(getAssetCandidate(project, candidateId)?.state).toBe('rejected')
})

it('等待写锁时放弃的候选不再写入监修意见，也不能验收转正', async () => {
	using f = await fixture()
	const { project, inspect, review, candidateId } = f
	const before = project.store.getAsset(workId, assetId)
	const { result } = await withAssetWriteLock(project, workId, assetId, () => {
		const result = inspect.execute('review', review)
		rejectCandidateByUser(project, { workId, assetId, candidateId })
		return { result }
	})
	expect((await result).isError).toBe(true)
	expect(
		(await inspect.execute('pass', { ...review, verdict: 'pass' })).isError,
	).toBe(true)
	expect(getAssetCandidate(project, candidateId)?.inspectionSummary).toBe(
		'用户放弃',
	)
	expect(project.store.getAsset(workId, assetId)).toEqual(before)
})

it('验收通过在锁内重新核对候选，不把刚放弃的图自动转正', async () => {
	using f = await fixture()
	const { project, inspect, review, candidateId } = f
	const { result } = await withAssetWriteLock(project, workId, assetId, () => {
		const result = inspect.execute('pass', { ...review, verdict: 'pass' })
		rejectCandidateByUser(project, { workId, assetId, candidateId })
		return { result }
	})
	expect((await result).isError).toBe(true)
	expect(getAssetCandidate(project, candidateId)?.state).toBe('rejected')
	expect(project.store.getAsset(workId, assetId)?.currentContent).toBeNull()
})

it('旧修订的待选图不自动采用，监修也不能覆盖新修订', async () => {
	using f = await fixture()
	const { project, inspect, review, adopt, candidateId } = f
	const old = project.store.getAsset(workId, assetId)
	assert(old)
	const latest = project.store.upsertAsset({
		...old,
		revision: old.revision + 1,
	})
	expect((await adopt.execute('implicit', { assetId })).details).toMatchObject({
		changed: false,
		outcome: 'unchanged',
		unchangedReason: 'stale_candidate',
	})
	expect(
		(await inspect.execute('pass', { ...review, verdict: 'pass' })).isError,
	).toBe(true)
	expect((await inspect.execute('reject', review)).isError).toBe(true)
	expect(getAssetCandidate(project, candidateId)?.state).toBe('pending')
	expect(project.store.getAsset(workId, assetId)).toEqual(latest)
})

it('有效驳回只登记一次，后续重复提交保留原意见', async () => {
	using f = await fixture()
	const { project, inspect, review, candidateId } = f
	const first = await inspect.execute('review', review)
	expect(first.details?.changed).toBe(true)
	expect(
		(await inspect.execute('again', { ...review, feedback: '改画树' })).isError,
	).toBe(true)
	expect(getAssetCandidate(project, candidateId)).toMatchObject({
		state: 'rejected',
		inspectionSummary: review.feedback,
	})
	expect(
		project.store.getAsset(workId, assetId)?.metadata.inspectionSummary,
	).toBe(review.feedback)
})

it.each([true, false])(
	'对话采用插画依据实际发布结果说明游玩版更新（缺背景：%s）',
	async (missing) => {
		using f = await fixture()
		const { root, project, candidateId } = f
		await scene(
			project,
			`${missing ? '@bg gate/day\n' : ''}@cg ${assetId}\n: 庭院。 #1111`,
		)
		await publishChapter(project, ref, 'production')
		const h = crewHarness(root, 'record', new Map([[workId, project]]), {
			offlineTurn: (n) =>
				n === 1
					? kernelSse('assets_adopt', { assetId, candidateId })
					: undefined,
		})
		try {
			const {
				session: { sessionId },
			} = await h.call('session.open', {
				workId,
				role: 'producer',
				anchorKind: 'work',
				anchorId: workId,
			})
			await h.call('session.send', {
				workId,
				sessionId,
				text: '采用石桥插画。',
			})
			await h.settled()
			const result = project.store
				.listSessionEntries(sessionId)
				.map((e) => e.content.message)
				.find(
					(m) =>
						typeof m === 'object' &&
						m !== null &&
						'role' in m &&
						m.role === 'toolResult',
				)
			assert(result && typeof result === 'object' && 'details' in result)
			expect(result.details).toMatchObject({
				outcome: 'adopted',
				changed: true,
				publication: {
					affected: 1,
					updated: missing ? 0 : 1,
					missingRefs: missing ? ['gate/day'] : [],
				},
			})
			const details = result.details as Record<string, unknown>
			const activity = toolActivity(
				project,
				workId,
				'assets_adopt',
				details,
				String,
			)
			for (const text of [
				JSON.stringify('content' in result && result.content),
				activity?.title,
			]) {
				expect(text).toContain('正式素材已更新')
				expect(text).toContain(missing ? '游玩版未更新' : '游玩版已更新')
			}
			expect(getAssetCandidate(project, candidateId)?.state).toBe('adopted')
			const live = snapshot(project.database, workId, chapterId)
			if (missing) expect(live).toBeUndefined()
			else expect(live?.scene.script).toContain(`@cg ${assetId}`)
			expect(
				h.events.filter(
					(e) =>
						e.type === 'chapter.changed' && e.payload.reason === 'republish',
				),
			).toHaveLength(missing ? 0 : 1)
		} finally {
			await h.shutdown()
		}
	},
)
