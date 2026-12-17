import { createHash } from 'node:crypto'
import sharp from 'sharp'
import { assert, expect, it } from 'vitest'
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
				expect(resumed).toBe(mode === 'same' ? 1 : 0)
				const result = getAttempt(p, workId, attemptId)
				expect(result.status).toBe('adopted')
				expect(listAssetCandidates(p, workId, assetId)).toHaveLength(1)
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
							assert('bytes' in req.resumeImage)
							return { bytes: req.resumeImage.bytes }
						},
						async renderImage(req) {
							const result = await transport.imageEngine.renderImage(req)
							if (images.length === 1) {
								req.onAccepted('recorded-image')
								await req.checkpoint?.({ bytes: result.bytes })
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

it('a manual redraw does not consume an earlier local checkpoint for the same asset', async () => {
	const assetId = 'cg-bridge'
	let images: string[] = []
	await replayScenario(
		async (h, p) => {
			const asset = pending(p, assetId)
			await scene(p, '@cg cg-bridge\n: 雨落。 #aaaa')
			await plan(h, p)
			const old = startModelRequest(p, {
				workId,
				targetId: assetId,
				inputRef: {
					assetId,
					assetRevision: asset.revision,
					upstreamResultRefs: [],
				},
			})
			old.accept('older-response')
			imageDeliveryCheckpoint(
				p,
				workId,
				assetId,
				asset.revision,
				old.requestKey,
			)?.save()
			old.interrupt('an older process failed after receiving a response')
			const { session } = await h.call('session.open', {
				workId,
				role: 'painter',
				anchorKind: 'chapter',
				anchorId: 'ch-1',
			})
			await h.call('session.send', {
				workId,
				sessionId: session.sessionId,
				text: '请调用 art_paint 手动重画 cg-bridge。',
			})
			await expect
				.poll(() => listAssetCandidates(p, workId, assetId).length, {
					timeout: 10_000,
				})
				.toBe(1)
			expect(images).toHaveLength(1)
			expect(readModelRequest(p, old.requestKey)).toMatchObject({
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
