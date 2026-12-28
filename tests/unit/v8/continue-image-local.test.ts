import { createHash } from 'node:crypto'
import sharp from 'sharp'
import { assert, expect, it } from 'vitest'
import { AgentRuntimeError } from '../../../packages/creator/src/agent-runtime'
import {
	getAttempt,
	listAssetCandidates,
	registerPainterCandidate,
} from '../../../packages/creator/src/domain/assets'
import {
	imageDeliveryCheckpoint,
	readModelRequest,
	resolveModelRequest,
	startModelRequest,
	unverifiedImageRequests,
} from '../../../packages/creator/src/domain/execution'
import { bindDecision, replayScenario } from '../../fixtures/crew-decisions'
import { textSse } from '../../fixtures/kernel-sse'
import {
	artTransport,
	assistant,
	chapterId,
	failure,
	inspect,
	pending,
	plan,
	scene,
	start,
	volumeId,
	workId,
} from '../../fixtures/v8-k6'

it('continues a verified local delivery without another model request or provider lookup', async () => {
	await replayScenario(async (h, project) => {
		const assetId = 'cg-local'
		const revision = pending(project, assetId).revision
		const request = startModelRequest(project, {
			workId,
			targetId: assetId,
			inputRef: { assetId, assetRevision: revision, upstreamResultRefs: [] },
		})
		request.accept('offline-reference')
		expect(unverifiedImageRequests(project, workId).get(assetId)).toBe(
			request.requestKey,
		)
		const checkpoint = imageDeliveryCheckpoint(
			project,
			workId,
			assetId,
			revision,
			request.requestKey,
		)
		expect(checkpoint).toBeDefined()
		checkpoint?.save()
		request.interrupt('offline download failure')
		await h.restart()
		expect(
			imageDeliveryCheckpoint(
				project,
				workId,
				'cg-other',
				revision,
				request.requestKey,
			),
		).toBeUndefined()
		expect(unverifiedImageRequests(project, workId).has(assetId)).toBe(false)
		let lookups = 0
		await expect(
			resolveModelRequest(project, request.requestKey, async () => {
				lookups++
				return undefined
			}),
		).resolves.toMatchObject({
			state: 'unknown',
			resultRef: 'local-image-delivery',
		})
		expect(lookups).toBe(0)
		const verified = imageDeliveryCheckpoint(
			project,
			workId,
			assetId,
			revision,
			request.requestKey,
		)
		expect(() => verified?.deliver('not-a-candidate')).toThrow()
		const image = await sharp({
			create: { width: 8, height: 8, channels: 3, background: '#335577' },
		})
			.png()
			.toBuffer()
		await registerPainterCandidate(project, {
			workId,
			volumeId,
			assetId,
			kind: 'cg',
			imageData: image,
			candidateId: 'original-candidate',
			targetRevision: revision,
			onRecord: (candidate) => verified?.deliver(candidate.candidateId),
		})
		expect(readModelRequest(project, request.requestKey)).toMatchObject({
			state: 'delivered',
			resultRef: 'original-candidate',
		})
		expect(
			project.database.prepare('SELECT count(*) AS n FROM model_request').get()
				?.n,
		).toBe(1)
	})
})

it('原样重试后已有可续下载的结果，旧占位不能盖住本次诊断', async () => {
	const assetId = 'cg-bridge'
	await replayScenario(
		async (h, p) => {
			pending(p, assetId)
			pending(p, 'cg-tree')
			await scene(
				p,
				'@cg cg-bridge\n: 雨落。 #aaaa\n@cg cg-tree\n: 风停。 #bbbb',
			)
			await plan(h, p)
			await start(h)
			const first = await failure(h, assetId)
			expect(first.item.issueKind).toBe('placeholder')
			expect(p.store.getAsset(workId, 'cg-tree')?.status).toBe('drawn')
			const chain = await h.call('workflow.chapter.chain', {
				workId,
				chapterId,
			})
			expect(
				chain.steps.find((step) => step.stepId === 'chapter_paint'),
			).toMatchObject({ status: 'failed', issueKind: 'placeholder' })
			const retry = await h.call('workflow.asset.retry', {
				...first.binding,
				mode: 'same',
			})
			const queue = await h.idle()
			const second = await failure(h, assetId)
			expect(second.binding).toMatchObject({
				failedAttemptId: retry.attemptId,
				expectedRevision: first.binding.expectedRevision,
			})
			const attempt = getAttempt(p, workId, retry.attemptId)
			assert(attempt.requestKey)
			expect(readModelRequest(p, attempt.requestKey)?.resultRef).toBe(
				'local-image-delivery',
			)
			expect(second.item.reason).toContain('不会重新生成')
			expect(second.item.issueKind).toBeUndefined()
			const entry = queue.entries.find((row) => row.workId === workId)
			expect(entry?.reason).toContain('不会重新生成')
			expect(entry?.issueKind).toBeUndefined()
			const { steps } = await h.call('workflow.chapter.chain', {
				workId,
				chapterId,
			})
			expect(
				steps.find((step) => step.stepId === 'chapter_paint')?.issueKind,
			).toBeUndefined()
		},
		(p, _b, mode) => {
			let first = true
			const tree = artTransport(p, mode, () => 'draw')
			return {
				offlineTurn: assistant,
				imageEngine: {
					async renderImage(req) {
						if (req.prompt.includes('cg-tree'))
							return tree.imageEngine.renderImage(req)
						if (first) {
							first = false
							req.onRefusal?.()
							throw new AgentRuntimeError({
								code: 'invalid_output',
								title: '图片生成失败',
								message: '图片服务未接受这张图。',
								suggestion: '请检查图片内容。',
								actions: ['retry'],
								retryable: false,
							})
						}
						req.onAccepted('recorded-image')
						await req.checkpoint?.({ url: 'https://offline.invalid/result' })
						throw new Error('Download interrupted')
					},
				},
			}
		},
	)
})

it.each(['same', 'rephrase', 'change_visual'] as const)(
	'retry %s uses only its own local request or creates a fresh one',
	async (mode) => {
		let images: string[] = []
		let resumed = 0
		const assetId = 'cg-bridge'
		await replayScenario(
			async (h, p) => {
				pending(p, assetId)
				await scene(p, '@cg cg-bridge\n: 雨落。 #aaaa')
				await plan(h, p)
				await start(h)
				const { binding } = await failure(h, assetId)
				const old = getAttempt(p, workId, binding.failedAttemptId)
				assert(old.requestKey)
				expect(images).toHaveLength(1)
				if (mode === 'same') {
					expect(listAssetCandidates(p, workId, assetId)).toEqual([])
					p.database.exec('DROP TRIGGER full_on_second_candidate')
				}
				expect(readModelRequest(p, old.requestKey)).toMatchObject({
					state: 'unknown',
					resultRef: 'local-image-delivery',
				})
				const checkpoint = `volumes/${volumeId}/works/${workId}/inputs/image-delivery/${createHash('sha256').update(old.requestKey).digest('hex')}`
				expect(await p.exists(checkpoint + '.bytes')).toBe(true)
				await p.writeFile(
					checkpoint + '.url',
					Buffer.from('https://offline.invalid/result?signature=test-only'),
				)
				const other = startModelRequest(p, {
					workId,
					targetId: assetId,
					inputRef: {
						assetId,
						assetRevision: binding.expectedRevision,
						upstreamResultRefs: [],
					},
				})
				other.accept('other-candidate')
				imageDeliveryCheckpoint(
					p,
					workId,
					assetId,
					binding.expectedRevision,
					other.requestKey,
				)?.save()
				other.interrupt('another candidate at the same revision')

				const queued = await h.restart()
				expect(
					queued.entries
						.find((entry) => entry.workId === workId)
						?.resumeRefs.some(
							(ref) => ref.requestKey === old.requestKey && ref.resultUnknown,
						),
				).toBe(false)
				const attemptId =
					mode === 'change_visual'
						? await (async () => {
								const proposal = await h.call('workflow.asset.proposeVisual', {
									...binding,
									instruction: '改用远景，保留提灯。',
								})
								assert(proposal.item.decisionRef)
								const approved = await h.call(
									'session.proposal.resolve',
									bindDecision(proposal.item.decisionRef, {
										assetId,
										failedAttemptId: binding.failedAttemptId,
										planRevision: proposal.planRevision,
									}),
								)
								expect(approved.receipt.decision).toBe('approve')
								const next = p.database
									.prepare(
										'SELECT current_attempt_id FROM asset_resolution WHERE item_id=? AND failed_attempt_id=?',
									)
									.get(
										binding.itemId,
										binding.failedAttemptId,
									)?.current_attempt_id
								assert(typeof next === 'string')
								return next
							})()
						: (await h.call('workflow.asset.retry', { ...binding, mode }))
								.attemptId
				await h.idle()
				expect(images).toHaveLength(mode === 'same' ? 1 : 2)
				expect(resumed).toBe(mode === 'same' ? 3 : 0)
				const result = getAttempt(p, workId, attemptId)
				expect(result.status).toBe('adopted')
				expect(listAssetCandidates(p, workId, assetId)).toHaveLength(
					mode === 'same' ? 2 : 1,
				)
				expect(readModelRequest(p, other.requestKey)).toMatchObject({
					state: 'unknown',
					resultRef: 'local-image-delivery',
				})
				if (mode === 'same') {
					expect(result.requestKey).toBe(old.requestKey)
					expect(readModelRequest(p, old.requestKey)).toMatchObject({
						state: 'delivered',
						resultRef: result.candidateId,
					})
					expect(await p.exists(checkpoint + '.bytes')).toBe(false)
					expect(await p.exists(checkpoint + '.url')).toBe(false)
					expect(await p.exists(checkpoint + '.1.url')).toBe(false)
					expect(await p.exists(checkpoint + '.2.bytes')).toBe(false)
				} else {
					expect(result.requestKey).not.toBe(old.requestKey)
					expect(readModelRequest(p, old.requestKey)?.state).toBe('unknown')
				}
			},
			(p, _b, recording) => {
				const transport = artTransport(p, recording, () => 'draw')
				images = transport.requests
				resumed = 0
				return {
					offlineTurn: assistant,
					imageEngine: {
						...transport.imageEngine,
						async resumeImage(req) {
							resumed++
							expect(req.onAccepted).toBeUndefined()
							expect(req.onRefusal).toBeUndefined()
							if ('url' in req.resumeImage) throw new Error('Expired download')
							return { bytes: req.resumeImage.bytes }
						},
						async renderImage(req) {
							const result = await transport.imageEngine.renderImage(req)
							if (images.length === 1) {
								req.onAccepted('recorded-image')
								await req.checkpoint?.({ bytes: result.bytes })
								await req.checkpoint?.(
									{ url: 'https://offline.invalid/expired' },
									1,
								)
								const sibling = await sharp(result.bytes)
									.negate()
									.png()
									.toBuffer()
								await req.checkpoint?.({ bytes: sibling }, 2)
								if (mode === 'same') {
									p.database.exec(`CREATE TRIGGER full_on_second_candidate BEFORE INSERT ON asset_candidate
										WHEN EXISTS (SELECT 1 FROM asset_candidate WHERE asset_id=NEW.asset_id)
										BEGIN SELECT RAISE(ABORT, 'disk full'); END`)
									return { ...result, additionalImages: [sibling] }
								}
								throw new Error(
									'Local conversion was interrupted after the provider response.',
								)
							}
							return result
						},
					},
				}
			},
		)
	},
)

it('original-image retry sends a pending candidate back to inspection without a new draw', async () => {
	const assetId = 'cg-bridge'
	let images: string[] = []
	let inspectOnRetry = false
	await replayScenario(
		async (h, p) => {
			pending(p, assetId)
			await scene(p, '@cg cg-bridge\n: 雨落。 #aaaa')
			await plan(h, p, { inspect: true })
			await start(h)
			const { binding } = await failure(h, assetId)
			const original = getAttempt(p, workId, binding.failedAttemptId)
			assert(original.candidateId)
			expect(images).toHaveLength(1)
			expect(listAssetCandidates(p, workId, assetId)).toMatchObject([
				{ candidateId: original.candidateId, state: 'pending' },
			])
			inspectOnRetry = true
			const retry = await h.call('workflow.asset.retry', {
				...binding,
				mode: 'same',
			})
			await h.idle()
			expect(images).toHaveLength(1)
			expect(getAttempt(p, workId, retry.attemptId)).toMatchObject({
				status: 'adopted',
				candidateId: original.candidateId,
			})
		},
		(p, _b, recording) => {
			const transport = artTransport(p, recording, () => 'draw')
			images = transport.requests
			inspectOnRetry = false
			return {
				...transport,
				offlineTurn(n, body) {
					const text = JSON.stringify(JSON.parse(body).messages.at(-1)?.content)
					if (text?.includes('art_inspect') && text.includes(assetId)) {
						if (!inspectOnRetry) return textSse('暂未完成验收。')
						const candidate = listAssetCandidates(p, workId, assetId).at(0)
						assert(candidate)
						return inspect(assetId, candidate.candidateId, 'pass')
					}
					return assistant(n, body)
				},
			}
		},
	)
})

it.each([false, true])(
	'W4: resuming a stopped batch works from its saved bytes, without another generation (channel paused: %s)',
	async (paused) => {
		let checkpoint = Promise.withResolvers<void>()
		let sends = 0
		let resumes = 0
		await replayScenario(
			async (h, p) => {
				const assetId = 'cg-bridge'
				pending(p, assetId)
				await scene(p, '@cg cg-bridge\n: 雨落。 #aaaa')
				await plan(h, p)
				await h.call('crew.start', { workId })
				await checkpoint.promise
				await h.call('crew.stop', { workId })
				await h.restart()
				await h.call('crew.resume', { workId })
				await h.idle()
				expect(sends).toBe(1)
				expect(resumes).toBe(1)
				expect(listAssetCandidates(p, workId, assetId)).toMatchObject([
					{ state: 'adopted' },
				])
			},
			(p, _, mode) => {
				checkpoint = Promise.withResolvers<void>()
				sends = 0
				resumes = 0
				const transport = artTransport(p, mode, () => 'draw')
				return {
					offlineTurn: assistant,
					// 接续前另一部作品触发了同一通道的额度暂停，已保存的结果仍能交付。
					readImagePause: async () =>
						paused && sends ? '图片额度已用完。' : undefined,
					imageEngine: {
						async renderImage(req) {
							sends++
							const result = await transport.imageEngine.renderImage(req)
							await req.checkpoint?.({ bytes: result.bytes })
							checkpoint.resolve()
							if (sends === 1)
								await new Promise<void>((resolve) =>
									req.signal?.addEventListener('abort', () => resolve(), {
										once: true,
									}),
								)
							return result
						},
						async resumeImage(req) {
							resumes++
							assert('bytes' in req.resumeImage)
							return { bytes: req.resumeImage.bytes }
						},
					},
				}
			},
		)
	},
)

it('a manual redraw does not consume another session or revision’s checkpoint for the same asset', async () => {
	const assetId = 'cg-bridge'
	let images: string[] = []
	await replayScenario(
		async (h, p) => {
			const asset = pending(p, assetId)
			await scene(p, '@cg cg-bridge\n: 雨落。 #aaaa')
			await plan(h, p)
			const { session } = await h.call('session.open', {
				workId,
				role: 'painter',
				anchorKind: 'chapter',
				anchorId: 'ch-1',
			})
			const { session: other } = await h.call('session.open', {
				workId,
				role: 'producer',
				anchorKind: 'work',
				anchorId: workId,
			})
			const oldKeys = []
			for (const [sessionId, assetRevision] of [
				[other.sessionId, asset.revision],
				[session.sessionId, asset.revision - 1],
			] as const) {
				const old = startModelRequest(p, {
					workId,
					sessionId,
					targetId: assetId,
					inputRef: { assetId, assetRevision, upstreamResultRefs: [] },
				})
				old.accept('older-response')
				imageDeliveryCheckpoint(
					p,
					workId,
					assetId,
					assetRevision,
					old.requestKey,
				)?.save()
				old.interrupt('an older process failed after receiving a response')
				oldKeys.push(old.requestKey)
			}
			await h.restart()
			await h.call('session.send', {
				workId,
				sessionId: session.sessionId,
				text: '请调用 art_paint 手动重画 cg-bridge。',
			})
			await h.settled()
			expect(listAssetCandidates(p, workId, assetId)).toHaveLength(1)
			expect(images).toHaveLength(1)
			for (const key of oldKeys)
				expect(readModelRequest(p, key)).toMatchObject({
					state: 'unknown',
					resultRef: 'local-image-delivery',
				})
		},
		(p, _b, recording) => {
			const transport = artTransport(p, recording, () => 'draw')
			images = transport.requests
			return { ...transport, offlineTurn: assistant }
		},
	)
})
