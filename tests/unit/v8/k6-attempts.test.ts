import { formatVersion, projectFiles } from '@novelive/format/model'
import { assert, expect, it } from 'vitest'
import { createArtPaintTool } from '../../../packages/creator/src/crew/tools/art/paint'
import {
	getAttempt,
	listAssetCandidates,
} from '../../../packages/creator/src/domain'
import { bindDecision, replayScenario } from '../../fixtures/crew-decisions'
import {
	artTransport,
	assistant,
	failure,
	inspect,
	paint,
	pending,
	picture,
	plan,
	requireFormalWrite,
	scene,
	start,
	volumeId,
	workId,
} from '../../fixtures/v8-k6'
import { workB } from '../../fixtures/work-packages/series'

it('G2 M5 / C21 / S38 / S39：两张失败图独立；原图与改画面只领一次，重试失败更换身份不换事项', async () => {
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
			expect(h.requests.length).toBeGreaterThan(1)
			expect(left.item.itemId).not.toBe(right.item.itemId)
			expect(left.item.groupId).toBe(right.item.groupId)
			assert(
				left.item.decisionRef?.decisionKind === 'change_visual',
				'左图失败后应能拒绝改画面',
			)
			const old = left.binding
			const original = getAttempt(p, workId, old.failedAttemptId)
			expect(original).toMatchObject({
				status: 'failed',
				input: {
					assetId: old.assetId,
					inputChapterRevision: 1,
					assetRevision: 1,
				},
				groupId: left.item.groupId,
			})
			assert(original.requestKey, '失败的原图应能关联模型请求')
			expect(
				p.database
					.prepare('SELECT state FROM model_request WHERE request_key=?')
					.get(original.requestKey),
			).toEqual({ state: 'delivered' })
			await expect(
				h.call('workflow.asset.retry', { ...old, workId: workB, mode: 'same' }),
			).rejects.toThrow()
			const rejection = {
				...bindDecision(left.item.decisionRef),
				decision: 'reject' as const,
			}
			await h.call('session.proposal.resolve', rejection)
			expect((await failure(h, old.assetId)).binding).toEqual(old)
			const proposal = await h.call('workflow.asset.proposeVisual', {
				...old,
				instruction: '保留提灯，改用远景。',
			})
			expect(proposal).toMatchObject({
				assetId: 'cg-bridge',
				failedAttemptId: old.failedAttemptId,
				previousVisual: original.input.description,
				planRevision: original.input.planRevision,
				proposedVisual: '改用雨幕中的远景石桥，保留提灯与人物轮廓。',
			})
			const ref = proposal.item.decisionRef
			assert(ref, '改画面提案应可直接决策')
			expect(ref).toMatchObject({
				itemId: old.itemId,
				proposalId: proposal.proposalId,
				decisionKind: 'change_visual',
			})
			const selection = {
				failedAttemptId: old.failedAttemptId,
				assetId: old.assetId,
				planRevision: proposal.planRevision,
			}
			await expect(
				h.call(
					'session.proposal.resolve',
					bindDecision(ref, { ...selection, planRevision: '失效方案' }),
				),
			).rejects.toThrow()
			const first = await h.call('workflow.asset.retry', {
				...old,
				mode: 'same',
			})
			expect(first.choice).toBe('same')
			// G2 M5：败方不再报冲突；可按胜出的处理身份查询实际进度，且不能伪造新的批准。
			const late = await h.call(
				'session.proposal.resolve',
				bindDecision(ref, selection),
			)
			expect(late.receipt).toMatchObject({
				decisionId: first.claimId,
				itemId: old.itemId,
				acceptedSelection: null,
			})
			expect(late.receipt.summary).toContain('原图重试')
			const repeated = await h.call(
				'session.proposal.resolve',
				bindDecision(ref, selection),
			)
			expect(repeated.receipt.decisionId).toBe(first.claimId)
			const read = await h.call('crew.decision', {
				workId,
				decisionId: first.claimId,
			})
			expect(read.summary).toContain('原图重试')
			await expect(
				h.call('crew.decision', { workId: workB, decisionId: first.claimId }),
			).rejects.toThrow()
			await expect(
				h.call(
					'session.proposal.resolve',
					bindDecision(ref, { ...selection, failedAttemptId: 'wrong' }),
				),
			).rejects.toThrow()
			expect(p.store.getProposal(ref.proposalId)?.status).toBe('expired')
			expect(
				p.database
					.prepare('SELECT count(*) n FROM decision WHERE proposal_id=?')
					.get(ref.proposalId)?.n,
			).toBe(0)
			expect(
				(await h.call('workflow.asset.usePlaceholder', old)).receipt,
			).toMatchObject({
				choice: 'same',
				claimId: first.claimId,
				attemptId: first.attemptId,
			})
			expect((await h.call('workflow.asset.skip', old)).receipt).toMatchObject({
				choice: 'same',
				claimId: first.claimId,
				attemptId: first.attemptId,
			})
			expect(
				p.database
					.prepare(
						'SELECT placeholder_ref FROM asset WHERE work_id=? AND asset_id=?',
					)
					.get(workId, old.assetId),
			).toEqual({ placeholder_ref: null })
			await h.idle()
			const newer = await failure(h, old.assetId)
			expect(newer.binding).toEqual({
				...old,
				failedAttemptId: first.attemptId,
			})
			expect(first.attemptId).not.toBe(old.failedAttemptId)
			expect(getAttempt(p, workId, first.attemptId)).toMatchObject({
				status: 'failed',
				taskId: first.taskId,
				itemId: old.itemId,
			})
			const retry = await h.call('workflow.asset.retry', {
				...old,
				mode: 'rephrase',
			})
			expect(retry).toMatchObject({
				choice: 'same',
				attemptId: first.attemptId,
				claimId: first.claimId,
				taskId: first.taskId,
				status: 'failed',
			})
			expect((await failure(h, right.binding.assetId)).binding).toEqual(
				right.binding,
			)
			const rightRef = right.item.decisionRef
			assert(
				rightRef?.decisionKind === 'change_visual',
				'上传前保留右图的原决策',
			)
			const uploaded = await h
				.call('bibleAssets.replaceUpload', {
					...right.binding,
					kind: 'cg',
					anchorId: 'ch-1',
					targetRevision: right.binding.expectedRevision,
					dataBase64: (await picture('teal')).toString('base64'),
				})
				.then(requireFormalWrite)
			expect(p.store.getProposal(rightRef.proposalId)?.status).toBe('expired')
			expect(
				getAttempt(p, workId, right.binding.failedAttemptId),
			).toMatchObject({ status: 'adopted' })
			expect(
				(await h.call('crew.items', { workId })).items.some(
					(i) => i.itemId === right.binding.itemId,
				),
			).toBe(false)
			expect(
				h.events.some(
					(e) =>
						e.type === 'workflow.assetChanged' &&
						e.payload.attemptId === right.binding.failedAttemptId &&
						e.payload.status === 'adopted',
				),
			).toBe(true)
			expect(
				await h.call('workflow.asset.retry', {
					...right.binding,
					mode: 'same',
				}),
			).toMatchObject({
				choice: 'upload',
				attemptId: right.binding.failedAttemptId,
				status: 'adopted',
			})
			expect(
				(await h.call('workflow.asset.skip', right.binding)).receipt,
			).toMatchObject({
				choice: 'upload',
				attemptId: right.binding.failedAttemptId,
				status: 'adopted',
			})
			const lateUpload = await h.call(
				'session.proposal.resolve',
				bindDecision(rightRef, {
					assetId: right.binding.assetId,
					failedAttemptId: right.binding.failedAttemptId,
					planRevision: getAttempt(p, workId, right.binding.failedAttemptId)
						.input.planRevision,
				}),
			)
			expect(lateUpload.receipt.summary).toContain('上传')
			expect(lateUpload.receipt.status).toBe('executed')
			expect(
				p.database
					.prepare('SELECT count(*) n FROM decision WHERE proposal_id=?')
					.get(rightRef.proposalId)?.n,
			).toBe(0)
			expect(
				p.store.getAsset(workId, right.binding.assetId)?.currentContent,
			).toEqual(uploaded.currentContent)
			expect(
				p.database
					.prepare(
						'SELECT choice FROM asset_resolution WHERE failed_attempt_id=?',
					)
					.all(old.failedAttemptId),
			).toEqual([{ choice: 'same' }])
			expect(
				h.events.some(
					(e) =>
						e.type === 'workflow.assetChanged' &&
						e.payload.attemptId === first.attemptId &&
						e.payload.status === 'failed',
				),
			).toBe(true)
			expect(
				h.events.filter(
					(e) =>
						e.type === 'asset.changed' && e.payload.assetId === old.assetId,
				),
			).toHaveLength(0)
		},
		(p, _b, mode) => ({ ...artTransport(p, mode), offlineTurn: assistant }),
	)
})

it('S39：批准改画面与普通重试共用一个失败回执，改写措辞不改原方案', async () => {
	await replayScenario(
		async (h, p) => {
			pending(p, 'cg-garden')
			await scene(p, '@cg cg-garden\n: 石桥笼在雨里。 #bbbb')
			await plan(h, p)
			await start(h)
			const { item, binding } = await failure(h, 'cg-garden')
			const old = getAttempt(p, workId, binding.failedAttemptId)
			const ref = item.decisionRef
			assert(ref?.decisionKind === 'change_visual', '失败图片应有改画面提案')
			const choice = bindDecision(ref, {
				assetId: binding.assetId,
				failedAttemptId: binding.failedAttemptId,
				planRevision: old.input.planRevision,
			})
			const proposal = p.store.getProposal(ref.proposalId)
			assert(proposal?.status === 'pending', '批准前的改画面提案必须待决')
			const payload = proposal.summary.payload
			assert(
				payload &&
					typeof payload === 'object' &&
					'proposedVisual' in payload &&
					typeof payload.proposedVisual === 'string',
				'提案必须包含新画面描述',
			)
			expect(payload).toMatchObject({
				previousVisual: old.input.description,
				failedAttemptId: old.attemptId,
				planRevision: old.input.planRevision,
			})
			const accepted = await h.call('session.proposal.resolve', choice)
			expect(accepted.proposal.status).toBe('approved')
			const receipt = await h.call('workflow.asset.retry', {
				...binding,
				mode: 'same',
			})
			expect(receipt).toMatchObject({
				choice: 'change_visual',
				claimId: choice.decisionId,
			})
			await h.idle()
			const revised = getAttempt(p, workId, receipt.attemptId)
			expect(revised.input.description).toBe(payload.proposedVisual)
			expect(revised.input.description).not.toEqual(old.input.description)
			expect(
				p.store.getAsset(workId, binding.assetId)?.metadata.description,
			).toBe(payload.proposedVisual)
			const echoed = await h.call(
				'session.proposal.resolve',
				bindDecision(ref, choice.selection),
			)
			expect(echoed.receipt).toMatchObject({
				decisionId: choice.decisionId,
				status: 'waiting',
			})
			await expect(
				h.call('session.proposal.resolve', {
					...bindDecision(ref),
					decision: 'reject',
				}),
			).rejects.toThrow()
			expect(
				(await h.call('workflow.asset.usePlaceholder', binding)).receipt,
			).toMatchObject({
				choice: 'change_visual',
				claimId: choice.decisionId,
				attemptId: receipt.attemptId,
			})
			expect(
				(await h.call('workflow.asset.skip', binding)).receipt,
			).toMatchObject({
				choice: 'change_visual',
				claimId: choice.decisionId,
				attemptId: receipt.attemptId,
			})
			expect(
				p.database
					.prepare('SELECT count(*) n FROM decision WHERE proposal_id=?')
					.get(ref.proposalId)?.n,
			).toBe(1)
			const again = await failure(h, 'cg-garden')
			expect(again.binding).toMatchObject({
				itemId: item.itemId,
				failedAttemptId: receipt.attemptId,
				expectedRevision: 2,
			})
			const before = h.requests.length
			const next = await h.call('workflow.asset.retry', {
				...again.binding,
				mode: 'rephrase',
				instruction: '强调人物站在岸边。',
			})
			await h.idle()
			expect(getAttempt(p, workId, next.attemptId)).toMatchObject({
				status: 'failed',
				input: { description: payload.proposedVisual },
			})
			expect(
				h.requests
					.slice(before)
					.some((body) =>
						body.includes('仅改写措辞，保持原画面内容不变。强调人物站在岸边。'),
					),
			).toBe(true)
			expect(
				p.database
					.prepare(
						"SELECT count(*) n FROM asset_attempt WHERE asset_id='cg-garden'",
					)
					.get()?.n,
			).toBe(3)
		},
		(p, _b, mode) => ({ ...artTransport(p, mode), offlineTurn: assistant }),
	)
})

it('S38：请求已受理而没有结果，重启与普通重试不重发，核对原请求才重画', async () => {
	let images: string[] = []
	await replayScenario(
		async (h, p) => {
			pending(p, 'cg-storm')
			await scene(p, '@cg cg-storm\n: 从远处传来雷声。 #aaaa')
			await plan(h, p)
			await start(h)
			const { item, binding } = await failure(h, 'cg-storm')
			const a = getAttempt(p, workId, binding.failedAttemptId)
			expect(a).toMatchObject({
				status: 'unknown',
				providerRef: 'pending-remote',
			})
			assert(item.imageDeliveryUnknown)
			expect(item.imageDeliveryUnknown.requestKey).toBe(a.requestKey)
			const exact = { workId, ...item.imageDeliveryUnknown }
			const calls = h.requests.length
			await h.restart()
			expect(h.requests).toHaveLength(calls)
			expect(
				(await h.call('crew.item', { workId, itemId: item.itemId }))
					.imageDeliveryUnknown,
			).toEqual(item.imageDeliveryUnknown)
			for (const mode of ['same', 'rephrase'] as const)
				await expect(
					h.call('workflow.asset.retry', { ...binding, mode }),
				).rejects.toThrow()
			expect(images).toHaveLength(1)
			await h.call('crew.request.retry', exact)
			await expect(h.call('crew.request.retry', exact)).rejects.toThrow()
			await h.idle()
			expect(images).toHaveLength(2)
			expect(p.store.getAsset(workId, 'cg-storm')?.status).toBe('drawn')
		},
		(p, _b, mode) => {
			const transport = artTransport(p, mode, () =>
				images.length === 1 ? 'unknown' : 'draw',
			)
			images = transport.requests
			return { ...transport, offlineTurn: assistant }
		},
	)
})

it('S38 / R:613：只中止所选单图，下一张意见绑定另一尝试；不打断整批', async () => {
	let release = Promise.withResolvers<void>()
	await replayScenario(
		async (h, p) => {
			for (const id of ['cg-left', 'cg-right']) pending(p, id)
			await scene(p, '@cg cg-left\n: 雪。 #aaaa\n@cg cg-right\n: 雨。 #bbbb')
			await plan(h, p)
			await h.call('crew.start', { workId })
			const running = () =>
				h.events.flatMap((e) =>
					e.type === 'workflow.assetChanged' && e.payload.status === 'painting'
						? [e.payload]
						: [],
				)
			try {
				await expect.poll(() => running().length, { timeout: 5000 }).toBe(2)
				const painting = running()
				const left = painting.find((e) => e.assetId === 'cg-left')
				const right = painting.find((e) => e.assetId === 'cg-right')
				assert(
					left?.sessionId && right?.sessionId,
					'两张在绘图片都应绑定画师会话',
				)
				expect(left.sessionId).not.toBe(right.sessionId)
				for (const e of [left, right]) {
					assert(e.sessionId)
					expect(p.store.getSession(e.sessionId)).toMatchObject({
						role: 'painter',
						anchorKind: 'chapter',
						anchorId: 'ch-1',
					})
					expect(getAttempt(p, workId, e.attemptId)).toMatchObject({
						assetId: e.assetId,
						sessionId: e.sessionId,
					})
				}
				await expect(
					h.call('session.send', {
						workId,
						sessionId: right.sessionId,
						assetAttemptId: left.attemptId,
						imageTiming: 'interrupt_one',
						text: '不能从右图会话误停左图',
					}),
				).rejects.toThrow()
				const { session: other } = await h.call('session.open', {
					workId,
					role: 'producer',
					anchorKind: 'work',
					anchorId: workId,
				})
				await expect(
					h.call('session.send', {
						workId,
						sessionId: other.sessionId,
						assetAttemptId: left.attemptId,
						imageTiming: 'interrupt_one',
						text: '不要误停左图',
					}),
				).rejects.toThrow()
				const stopped = await h.call('session.send', {
					workId,
					sessionId: left.sessionId,
					assetAttemptId: left.attemptId,
					imageTiming: 'interrupt_one',
					text: '只停左边这张。',
				})
				const later = await h.call('session.send', {
					workId,
					sessionId: right.sessionId,
					assetAttemptId: right.attemptId,
					imageTiming: 'next_image',
					text: '下次保留桥上的石灯。',
				})
				expect(stopped).toMatchObject({
					affectedAttemptId: left.attemptId,
					mode: 'steered',
					effectiveAt: 'now',
				})
				expect(later).toMatchObject({
					affectedAttemptId: right.attemptId,
					mode: 'queued',
					effectiveAt: 'next_turn',
				})
				for (const [{ sessionId, entry }, label] of [
					[stopped, '只停左边这张。'],
					[later, '下次保留桥上的石灯。'],
				] as const) {
					const { entries } = await h.call('session.get', { workId, sessionId })
					expect(
						entries.find((e) => e.entryId === entry.entryId),
					).toMatchObject({
						origin: 'user',
						messageRole: 'user',
						text: label,
					})
				}
			} finally {
				release.resolve()
			}
			await h.idle()
			const left = await failure(h, 'cg-left')
			const right = await failure(h, 'cg-right')
			expect(getAttempt(p, workId, left.binding.failedAttemptId)).toMatchObject(
				{
					status: 'interrupted',
					instruction: '只停左边这张。',
					requestKey: null,
				},
			)
			expect(
				getAttempt(p, workId, right.binding.failedAttemptId),
			).toMatchObject({
				status: 'failed',
				instruction: '下次保留桥上的石灯。',
				requestKey: expect.any(String),
			})
			const before = h.requests.length
			await h.call('workflow.asset.retry', { ...right.binding, mode: 'same' })
			await h.idle()
			expect(
				h.requests
					.slice(before)
					.some((body) => body.includes('下次保留桥上的石灯。')),
			).toBe(true)
			expect(
				h.requests
					.slice(before)
					.some((body) => body.includes('只停左边这张。')),
			).toBe(false)
		},
		(p, _b, mode) => {
			release = Promise.withResolvers<void>()
			return {
				...artTransport(p, mode),
				offlineTurn: assistant,
				beforeModel: async (_work, role) => {
					if (role === 'painter') await release.promise
				},
			}
		},
	)
})

it('W4：单图已受理后叫停，继续制作和重启都不自动生成，明确重试只发一次', async () => {
	let accepted = Promise.withResolvers<void>()
	let images: string[] = []
	await replayScenario(
		async (h, p) => {
			const assetId = 'cg-storm'
			pending(p, assetId)
			await scene(p, '@cg cg-storm\n: 从远处传来雷声。 #aaaa')
			await plan(h, p)
			await h.call('crew.start', { workId })
			await accepted.promise
			const painting = h.events.flatMap((e) =>
				e.type === 'workflow.assetChanged' && e.payload.status === 'painting'
					? [e.payload]
					: [],
			)[0]
			assert(painting.sessionId)
			await h.call('session.send', {
				workId,
				sessionId: painting.sessionId,
				assetAttemptId: painting.attemptId,
				imageTiming: 'interrupt_one',
				text: '请停下这张图。',
			})
			await h.idle()
			const { item, binding } = await failure(h, assetId)
			const attempt = getAttempt(p, workId, binding.failedAttemptId)
			expect(attempt).toMatchObject({
				status: 'unknown',
				providerRef: 'received',
			})
			expect(images).toHaveLength(1)
			await h.restart()
			await h.call('crew.resume', { workId })
			await h.idle()
			expect(images).toHaveLength(1)
			assert(item.imageDeliveryUnknown)
			await h.call('crew.request.retry', {
				workId,
				...item.imageDeliveryUnknown,
			})
			await h.idle()
			expect(images).toHaveLength(2)
			expect(p.store.getAsset(workId, assetId)?.status).toBe('drawn')
		},
		(p, _, mode) => {
			accepted = Promise.withResolvers<void>()
			images = []
			const transport = artTransport(p, mode, () => 'draw')
			return {
				offlineTurn: assistant,
				imageEngine: {
					async renderImage(req) {
						images.push(req.prompt)
						if (images.length === 1) {
							req.onAccepted('received')
							accepted.resolve()
							await new Promise<void>((resolve) =>
								req.signal?.addEventListener('abort', () => resolve(), {
									once: true,
								}),
							)
							req.signal?.throwIfAborted()
						}
						return transport.imageEngine.renderImage(req)
					},
				},
			}
		},
	)
})

it('C21 / R:610 / S43：直聊只发候选，在监修方保存新旧方案，按组预览、采用后才发正式变更', async () => {
	await replayScenario(
		async (h, p) => {
			const assetId = 'cg-island'
			pending(p, assetId)
			const { session: painter } = await h.call('session.open', {
				workId,
				role: 'painter',
				anchorKind: 'cg',
				anchorId: assetId,
			})
			await h.call('session.send', {
				workId,
				sessionId: painter.sessionId,
				text: '请画孤岛。',
			})
			await h.settled()
			const candidates = h.events.flatMap((e) =>
				e.type === 'asset.candidatesChanged' ? [e.payload] : [],
			)
			expect(candidates).toHaveLength(1)
			const { candidateId, groupId } = candidates[0]
			expect(candidates[0]).toMatchObject({
				workId,
				assetId,
				sessionId: painter.sessionId,
			})
			expect(h.events.some((e) => e.type === 'asset.changed')).toBe(false)
			const { session: supervisor } = await h.call('session.open', {
				workId,
				role: 'art_supervisor',
				anchorKind: 'cg',
				anchorId: assetId,
			})
			await h.call('session.send', {
				workId,
				sessionId: supervisor.sessionId,
				text: '请提交新画面方案。候选图 ' + candidateId,
			})
			await h.settled()
			expect(
				p.store.listProposals(workId).map((p) => p.actionKind),
				JSON.stringify({
					requests: h.requests.length,
					history: p.store
						.listSessionEntries(supervisor.sessionId)
						.map((e) => e.content),
				}),
			).toEqual(['art.desensitize'])
			const { item, binding } = await failure(h, assetId)
			expect(item).toMatchObject({
				groupId,
				decisionRef: { decisionKind: 'change_visual' },
			})
			const a = getAttempt(p, workId, binding.failedAttemptId)
			assert(item.proposalId, '失败事项应指向改画面提案')
			expect(
				p.store.getProposal(item.proposalId)?.summary.payload,
			).toMatchObject({
				previousVisual: '石桥近景',
				proposedVisual: '调整为带灯笼的远景',
				failedAttemptId: a.attemptId,
				groupId,
				planRevision: a.input.planRevision,
			})
			const page = await h.call('bibleAssets.candidates', {
				workId,
				assetId,
				groupId,
				limit: 1,
			})
			expect(page.candidates).toMatchObject([
				{
					candidateId,
					state: 'pending',
					cachePath: expect.stringMatching(/\.webp$/u),
				},
			])
			await expect(
				h.call('workflow.asset.adoptCandidate', {
					...binding,
					groupId: '另一组',
					candidateId,
				}),
			).rejects.toThrow()
			const selected = await h.call('workflow.asset.adoptCandidate', {
				...binding,
				groupId,
				candidateId,
			})
			expect(selected.receipt).toMatchObject({
				choice: 'candidate',
				status: 'adopted',
				itemId: item.itemId,
			})
			const formal = p.store.getAsset(workId, assetId)
			assert(formal?.currentContent, '采用候选应产生正式内容')
			expect(
				h.events.flatMap((e) =>
					e.type === 'asset.changed' ? [e.payload] : [],
				),
			).toEqual([
				expect.objectContaining({
					assetId,
					activeRef: formal.currentContent,
					reason: 'adopted',
					chapterIds: [],
				}),
			])
			expect(formal.currentContent?.contentId).toMatch(/^[a-f0-9]{64}$/u)
			expect(
				(
					await h.call('bibleAssets.candidates', { workId, assetId, groupId })
				).candidates.filter((c) => c.state === 'adopted'),
			).toHaveLength(1)
			const stale = await h.call('workflow.asset.skip', binding)
			expect(stale.receipt).toEqual(selected.receipt)
			expect(p.store.getAsset(workId, assetId)).toEqual(formal)
		},
		(p, _b, mode) => ({
			...artTransport(p, mode, () => 'draw'),
			offlineTurn: (n) => {
				if (n === 1) return paint('cg-island')
				if (n === 3) {
					const id = p.database
						.prepare(
							"SELECT candidate_id FROM asset_candidate WHERE asset_id='cg-island'",
						)
						.get()?.candidate_id
					if (!id) throw new Error('缺少真实候选')
					return inspect('cg-island', String(id))
				}
			},
		}),
	)
})

it('S39：通用 bibleAssets.adoptCandidate 认领同一失败并使旧改画面提案失效', async () => {
	await replayScenario(
		async (h, p) => {
			const assetId = 'cg-lantern'
			pending(p, assetId)
			const { session: painter } = await h.call('session.open', {
				workId,
				role: 'painter',
				anchorKind: 'cg',
				anchorId: assetId,
			})
			await h.call('session.send', {
				workId,
				sessionId: painter.sessionId,
				text: '请画灯笼。',
			})
			await h.settled()
			const created = h.events.find((e) => e.type === 'asset.candidatesChanged')
			if (created?.type !== 'asset.candidatesChanged')
				throw new Error('缺少候选事件')
			const { candidateId } = created.payload
			const { session: supervisor } = await h.call('session.open', {
				workId,
				role: 'art_supervisor',
				anchorKind: 'cg',
				anchorId: assetId,
			})
			await h.call('session.send', {
				workId,
				sessionId: supervisor.sessionId,
				text: '请提交新画面方案。候选图 ' + candidateId,
			})
			await h.settled()
			const { item, binding } = await failure(h, assetId)
			const proposalRef = item.decisionRef
			assert(
				proposalRef?.decisionKind === 'change_visual',
				'采用候选前应有未决的改画面提案',
			)
			const adopted = await h
				.call('bibleAssets.adoptCandidate', {
					...binding,
					candidateId,
					targetRevision: binding.expectedRevision,
				})
				.then(requireFormalWrite)
			expect(p.store.getProposal(proposalRef.proposalId)?.status).toBe(
				'expired',
			)
			expect(getAttempt(p, workId, binding.failedAttemptId)).toMatchObject({
				status: 'adopted',
			})
			expect(
				(await h.call('workflow.asset.skip', binding)).receipt,
			).toMatchObject({
				choice: 'candidate',
				attemptId: binding.failedAttemptId,
				status: 'adopted',
			})
			expect(
				await h.call('workflow.asset.retry', { ...binding, mode: 'same' }),
			).toMatchObject({
				choice: 'candidate',
				attemptId: binding.failedAttemptId,
				status: 'adopted',
			})
			const failed = getAttempt(p, workId, binding.failedAttemptId)
			const lateAdoption = await h.call(
				'session.proposal.resolve',
				bindDecision(proposalRef, {
					assetId,
					failedAttemptId: binding.failedAttemptId,
					planRevision: failed.input.planRevision,
				}),
			)
			expect(lateAdoption.receipt.summary).toContain('采用')
			expect(lateAdoption.receipt.status).toBe('executed')
			expect(
				p.database
					.prepare('SELECT count(*) n FROM decision WHERE proposal_id=?')
					.get(proposalRef.proposalId)?.n,
			).toBe(0)
			expect(p.store.getAsset(workId, assetId)?.currentContent).toEqual(
				adopted.currentContent,
			)
		},
		(p, _b, mode) => ({
			...artTransport(p, mode, () => 'draw'),
			offlineTurn: (n) => {
				if (n === 1) return paint('cg-lantern')
				if (n === 3) {
					const id = p.database
						.prepare(
							"SELECT candidate_id FROM asset_candidate WHERE asset_id='cg-lantern'",
						)
						.get()?.candidate_id
					if (!id) throw new Error('缺少真实候选')
					return inspect('cg-lantern', String(id))
				}
			},
		}),
	)
})

it('G2 B1：画师复用手动会话，停止后点继续只画后章，不重发没有结果的图', async () => {
	let entered = Promise.withResolvers<void>(),
		release = Promise.withResolvers<void>()
	let images: string[] = []
	await replayScenario(
		async (h, p) => {
			const assetId = 'cg-bridge'
			pending(p, assetId)
			await scene(p, '@cg cg-bridge\n: 雨落。 #aaaa')
			pending(p, 'cg-tree', 'ch-2')
			await scene(p, '@cg cg-tree\n: 树。 #bbbb', 'ch-2')
			const { session } = await h.call('session.open', {
				workId,
				role: 'painter',
				anchorKind: 'chapter',
				anchorId: 'ch-1',
			})
			await plan(h, p)
			await h.call('crew.start', { workId })
			await entered.promise
			const stopping = h.call('crew.stop', { workId })
			try {
				await expect
					.poll(
						() =>
							p.database
								.prepare('SELECT manual_stop FROM work WHERE work_id=?')
								.get(workId)?.manual_stop,
					)
					.toBe(1)
			} finally {
				release.resolve()
			}
			await stopping
			expect(images).toHaveLength(1)
			await h.restart()
			expect(images).toHaveLength(1)
			await h.call('crew.resume', { workId })
			const queue = await h.idle()
			expect(images).toHaveLength(2)
			expect(images[1]).toContain('cg-tree')
			expect(p.store.getAsset(workId, 'cg-tree')?.status).toBe('drawn')
			const ref = queue.entries[0].resumeRefs.find(
				(r) => r.requestKind === 'image',
			)
			assert(ref?.requestKey)
			await h.call('crew.request.retry', {
				workId,
				requestKey: ref.requestKey,
				executionId: ref.executionId,
			})
			await h.idle()
			expect(images).toHaveLength(3)
			expect(
				p.database
					.prepare(
						'SELECT r.state,e.session_id FROM model_request r JOIN task_execution e USING(execution_id) WHERE r.target_id=?',
					)
					.all(assetId),
			).toEqual([
				{ state: 'unknown', session_id: session.sessionId },
				{ state: 'delivered', session_id: session.sessionId },
			])
		},
		(p, _b, mode) => {
			entered = Promise.withResolvers<void>()
			release = Promise.withResolvers<void>()
			const transport = artTransport(
				p,
				mode,
				() => 'draw',
				async () => {
					entered.resolve()
					await release.promise
				},
			)
			images = transport.requests
			return { ...transport, offlineTurn: assistant }
		},
	)
})

it('G2R2 N3 / G2 B4：未发请求即停止的单图重试必须按原尝试接续，不能空交付', async () => {
	let entered = Promise.withResolvers<void>(),
		release = Promise.withResolvers<void>()
	let images: string[] = []
	let styleReferences: Buffer[][] = []
	let hold = false
	await replayScenario(
		async (h, p) => {
			const assetId = 'cg-bridge'
			const style = projectFiles.style({ workId, volumeId, level: 'work' })
			const path = 'assets/frozen-style.png'
			const reference = await picture('blue')
			await p.writeFile(path, reference)
			await p.write(style, {
				formatVersion,
				entries: [
					{
						id: 'style',
						status: 'confirmed',
						description: '水彩庭院',
						references: [{ path, description: '旧水彩参考' }],
					},
				],
			})
			pending(p, assetId)
			await scene(p, '@cg cg-bridge\n: 雨落。 #aaaa')
			await plan(h, p)
			await start(h)
			const { binding } = await failure(h, assetId)
			hold = true
			const retry = await h.call('workflow.asset.retry', {
				...binding,
				mode: 'same',
			})
			await entered.promise
			const frozen = getAttempt(p, workId, retry.attemptId)
			const stopping = h.call('crew.stop', { workId })
			try {
				await expect
					.poll(
						() =>
							p.database
								.prepare('SELECT manual_stop FROM work WHERE work_id=?')
								.get(workId)?.manual_stop,
					)
					.toBe(1)
			} finally {
				hold = false
				release.resolve()
			}
			await stopping
			expect(getAttempt(p, workId, retry.attemptId)).toMatchObject({
				status: 'interrupted',
				requestKey: null,
			})
			expect(images).toHaveLength(1)
			const snapshot = frozen.input.styleSnapshotRef
			if (!snapshot) throw new Error('未冻结绘制的画风输入。')
			const bytes = await p.readFile(snapshot.path)
			expect(images[0]).toContain('水彩庭院')
			await p.writeFile(path, await picture('red'))
			await p.write(style, {
				formatVersion,
				entries: [
					{ id: 'style', status: 'confirmed', description: '更换后的水墨风' },
				],
			})
			await h.restart()
			await h.call('crew.resume', { workId })
			await h.idle()
			expect(images).toHaveLength(2)
			const resumed = getAttempt(p, workId, retry.attemptId)
			expect.soft(images[1]).toContain('水彩庭院')
			expect(styleReferences).toEqual([[reference], [reference]])
			expect.soft(images[1]).not.toContain('更换后的水墨风')
			expect.soft(resumed.input.styleSnapshotRef).toEqual(snapshot)
			expect(await p.readFile(snapshot.path)).toEqual(bytes)
			const refs = p.database
				.prepare(
					"SELECT json_extract(input_ref,'$.styleSnapshotRef.contentId') AS digest FROM task_execution WHERE execution_id=? OR execution_id=(SELECT execution_id FROM model_request WHERE request_key=?)",
				)
				.all(resumed.executionId, resumed.requestKey)
			expect
				.soft(refs)
				.toEqual([
					{ digest: snapshot.contentId },
					{ digest: snapshot.contentId },
				])
			expect(resumed).toMatchObject({
				status: 'adopted',
				taskId: frozen.taskId,
				input: {
					description: frozen.input.description,
					planRevision: frozen.input.planRevision,
					assetRevision: frozen.input.assetRevision,
				},
				requestKey: expect.any(String),
			})
			expect(
				p.database
					.prepare(
						'SELECT status,execution_id FROM task_execution WHERE resumes_execution_id=? AND task_id=?',
					)
					.all(frozen.executionId, frozen.taskId),
			).toEqual([{ status: 'delivered', execution_id: resumed.executionId }])
			expect(
				(await h.call('crew.item', { workId, itemId: binding.itemId })).status,
			).toBe('resolved')
			await h.restart()
			expect(images).toHaveLength(2)
		},
		(p, _b, mode) => {
			hold = false
			styleReferences = []
			entered = Promise.withResolvers<void>()
			release = Promise.withResolvers<void>()
			let first = true
			const transport = artTransport(
				p,
				mode,
				() => {
					if (!first) return 'draw'
					first = false
					return 'refuse'
				},
				async (_prompt, refs) => {
					styleReferences.push(
						refs.filter((r) => r.role === 'style').map((r) => r.bytes),
					)
				},
			)
			images = transport.requests
			return {
				...transport,
				offlineTurn: assistant,
				beforeModel: async (_id, role) => {
					if (hold && role === 'painter') {
						entered.resolve()
						await release.promise
					}
				},
			}
		},
	)
})
it('G2 B5：新画面取代首个待批方案，批准的是刚刚展示的版本', async () => {
	await replayScenario(
		async (h, p) => {
			const assetId = 'cg-bridge'
			pending(p, assetId)
			await scene(p, '@cg cg-bridge\n: 雨落。 #aaaa')
			await plan(h, p)
			await start(h)
			const { item, binding } = await failure(h, assetId)
			const prior = item.decisionRef
			assert(prior, '生成新方案前应有旧提案')
			expect(p.store.getProposal(prior.proposalId)?.status).toBe('pending')
			const fresh = await h.call('workflow.asset.proposeVisual', {
				...binding,
				instruction: '改成提灯和石桥的远景。',
			})
			assert(fresh.item.decisionRef, '新方案应有独立决策引用')
			expect(fresh.item.decisionRef.proposalId).toBe(fresh.proposalId)
			expect(fresh.proposalId).not.toBe(prior.proposalId)
			expect(p.store.getProposal(prior.proposalId)?.status).toBe('expired')
			expect(
				p.store
					.listProposals(workId, { status: 'pending' })
					.filter((row) => row.targetId === assetId)
					.map((row) => row.proposalId),
			).toEqual([fresh.proposalId])
			const choice = {
				assetId,
				failedAttemptId: binding.failedAttemptId,
				planRevision: fresh.planRevision,
			}
			await expect(
				h.call('session.proposal.resolve', bindDecision(prior, choice)),
			).rejects.toThrow()
			await h.call(
				'session.proposal.resolve',
				bindDecision(fresh.item.decisionRef, choice),
			)
			await h.idle()
			expect(p.store.getAsset(workId, assetId)?.metadata.description).toBe(
				fresh.proposedVisual,
			)
		},
		(p, _b, mode) => ({ ...artTransport(p, mode), offlineTurn: assistant }),
	)
})
it('G2 B6：原图重试已认领，通用上传不得覆盖胜出选择，重启后仍然回显', async () => {
	await replayScenario(
		async (h, p) => {
			const assetId = 'cg-bridge'
			pending(p, assetId)
			await scene(p, '@cg cg-bridge\n: 雨落。 #aaaa')
			await plan(h, p)
			await start(h)
			const { binding } = await failure(h, assetId)
			const original = p.store.getAsset(workId, assetId)
			await h.call('crew.stop', { workId })
			const retry = await h.call('workflow.asset.retry', {
				...binding,
				mode: 'same',
			})
			const payload = {
				...binding,
				targetRevision: binding.expectedRevision,
				anchorId: 'ch-1',
				kind: 'cg' as const,
				dataBase64: (await picture('gold')).toString('base64'),
			}
			const winning = {
				choice: 'same',
				claimId: retry.claimId,
				attemptId: retry.attemptId,
			}
			const later = await h.call('bibleAssets.replaceUpload', payload)
			expect(later).toMatchObject({ receipt: winning })
			expect(p.store.getAsset(workId, assetId)).toEqual(original)
			await expect(
				h.call('bibleAssets.replaceUpload', { ...payload, itemId: 'wrong' }),
			).rejects.toThrow()
			const nextRevision = binding.expectedRevision + 1
			await expect(
				h.call('bibleAssets.replaceUpload', {
					...payload,
					targetRevision: nextRevision,
					expectedRevision: nextRevision,
				}),
			).rejects.toThrow()
			await h.restart()
			expect(await h.call('bibleAssets.replaceUpload', payload)).toMatchObject({
				receipt: winning,
			})
			await h.call('crew.resume', { workId })
			await h.idle()
			expect(getAttempt(p, workId, retry.attemptId).status).toBe('adopted')
			const current = p.store.getAsset(workId, assetId)
			expect(await h.call('bibleAssets.replaceUpload', payload)).toMatchObject({
				receipt: { ...winning, status: 'adopted' },
			})
			expect(p.store.getAsset(workId, assetId)).toEqual(current)
			expect(
				(await h.call('crew.item', { workId, itemId: binding.itemId })).status,
			).toBe('resolved')
		},
		(p, _b, mode) => {
			let first = true
			return {
				...artTransport(p, mode, () => {
					if (!first) return 'draw'
					first = false
					return 'refuse'
				}),
				offlineTurn: assistant,
			}
		},
	)
})

for (const action of ['approve', 'retry', 'placeholder'] as const) {
	it('G2 M4：修订 0 无正式图无候选的拒绘可以处理 ' + action, async () => {
		await replayScenario(
			async (h, p) => {
				const assetId = 'cg-sensitive'
				const { session } = await h.call('session.open', {
					workId,
					role: 'art_supervisor',
					anchorKind: 'chapter',
					anchorId: 'ch-1',
				})
				await h.call('session.send', {
					workId,
					sessionId: session.sessionId,
					text: '请依据本章插图的石桥近景提出调整方案。',
				})
				await h.settled()
				const { item, binding } = await failure(h, assetId)
				expect(binding.expectedRevision).toBe(0)
				expect(p.store.getAsset(workId, assetId)).toBeFalsy()
				if (action === 'approve') {
					assert(
						item.decisionRef?.decisionKind === 'change_visual',
						'无正式图时也应能批准改画面',
					)
					// 对话里的「同意」只说同意，针对哪次失败由提案自己记着。
					const approved = await h.call(
						'session.proposal.resolve',
						bindDecision(item.decisionRef),
					)
					expect(approved.proposal.status).toBe('approved')
					expect(p.store.getAsset(workId, assetId)?.metadata.description).toBe(
						'调整为带灯笼的远景',
					)
				} else if (action === 'retry') {
					const receipt = await h.call('workflow.asset.retry', {
						...binding,
						mode: 'same',
					})
					await h.idle()
					expect(getAttempt(p, workId, receipt.attemptId)).toMatchObject({
						status: 'adopted',
						input: { description: '石桥近景' },
					})
					expect(p.store.getAsset(workId, assetId)?.status).toBe('drawn')
				} else {
					const { receipt } = await h.call(
						'workflow.asset.usePlaceholder',
						binding,
					)
					expect(receipt.status).toBe('placeholder')
					expect(p.store.getAsset(workId, assetId)).toMatchObject({
						kind: 'cg',
						status: 'placeholder',
						metadata: { chapterId: 'ch-1' },
					})
				}
				expect(
					p.database
						.prepare(
							'SELECT count(*) n FROM asset_resolution WHERE failed_attempt_id=?',
						)
						.get(binding.failedAttemptId)?.n,
				).toBe(1)
			},
			(p, _b, mode) => ({
				...artTransport(p, mode, () => 'draw'),
				offlineTurn: (n, body) => {
					if (n === 1) return inspect('cg-sensitive')
					const last = (
						JSON.parse(body) as {
							messages: { role: string; content: unknown }[]
						}
					).messages.at(-1)
					const prompt = JSON.stringify(last?.content ?? '')
					if (last?.role === 'user' && prompt.includes('art_inspect')) {
						const candidate = prompt.match(/候选版本「([^」]+)」/u)?.[1]
						if (!candidate) throw new Error('监修消息没有指明候选。')
						return inspect('cg-sensitive', candidate, 'pass')
					}
					return assistant(n, body)
				},
			}),
		)
	})
}

it('G2 B6 追加：原修订未变化，未绑定失败的旧上传不能覆盖已认领的重试', async () => {
	await replayScenario(
		async (h, p) => {
			const assetId = 'cg-bridge'
			pending(p, assetId)
			await scene(p, '@cg cg-bridge\n: 夜雨。 #1111')
			await plan(h, p)
			await start(h)
			const { binding } = await failure(h, assetId)
			await h.call('crew.stop', { workId })
			const retry = await h.call('workflow.asset.retry', {
				...binding,
				mode: 'same',
			})
			const original = p.store.getAsset(workId, assetId)
			await expect(
				h.call('bibleAssets.replaceUpload', {
					workId,
					assetId,
					targetRevision: binding.expectedRevision,
					kind: 'cg',
					anchorId: 'ch-1',
					dataBase64: (await picture('gold')).toString('base64'),
				}),
			).rejects.toThrow()
			expect(p.store.getAsset(workId, assetId)).toEqual(original)
			expect(getAttempt(p, workId, retry.attemptId).status).toBe('queued')
			expect(
				(await h.call('workflow.asset.skip', binding)).receipt,
			).toMatchObject({ choice: 'same', claimId: retry.claimId })
		},
		(p, _b, mode) => ({ ...artTransport(p, mode), offlineTurn: assistant }),
	)
})

it('G2R2 N3：正式画风改变后旧执行终结，旧选择仍回显，继续制作按新画风补画缺件', async () => {
	let images: string[] = []
	await replayScenario(
		async (h, p) => {
			const assetId = 'cg-bridge'
			pending(p, assetId)
			await scene(p, '@cg cg-bridge\n: 雨落。 #aaaa')
			await plan(h, p)
			await start(h)
			const { binding } = await failure(h, assetId)
			await h.call('crew.stop', { workId })
			const retry = await h.call('workflow.asset.retry', {
				...binding,
				mode: 'same',
			})
			const a = getAttempt(p, workId, retry.attemptId)
			const style = p.store.getAsset(workId, 'main_visual')
			if (!style) throw new Error('未采用主视觉。')
			const changed = await h
				.call('bibleAssets.replaceUpload', {
					workId,
					assetId: 'main_visual',
					targetRevision: style.revision,
					kind: 'style',
					dataBase64: (await picture('magenta')).toString('base64'),
				})
				.then(requireFormalWrite)
			await h.call('crew.resume', { workId })
			const queue = await h.idle()
			expect(getAttempt(p, workId, a.attemptId).status).toBe('superseded')
			const executions = () =>
				p.database
					.prepare(
						'SELECT status FROM task_execution WHERE task_id=? ORDER BY rowid',
					)
					.all(a.taskId)
			expect.soft(executions()).toEqual([{ status: 'superseded' }])
			expect
				.soft(queue.entries.find((e) => e.workId === workId))
				.toMatchObject({
					resumeRequired: false,
					resumeRefs: [],
					state: 'needs_attention',
				})
			await h.restart()
			await h.call('crew.resume', { workId })
			await h.idle()
			expect.soft(executions()).toEqual([{ status: 'superseded' }])
			expect(images).toHaveLength(2)
			expect(
				(await h.call('workflow.asset.usePlaceholder', binding)).receipt,
			).toMatchObject({
				claimId: retry.claimId,
				attemptId: retry.attemptId,
				choice: 'same',
				status: 'superseded',
			})
			const fresh = await failure(h, assetId)
			expect(fresh.item.status).toBe('open')
			expect(fresh.binding.failedAttemptId).not.toBe(binding.failedAttemptId)
			expect(
				getAttempt(p, workId, fresh.binding.failedAttemptId).input.styleRef,
			).toEqual(changed.currentContent)
			expect(
				(await h.call('workflow.asset.usePlaceholder', fresh.binding)).receipt,
			).toMatchObject({ choice: 'placeholder' })
			await h.idle()
			expect(images).toHaveLength(2)
		},
		(p, _b, mode) => {
			const transport = artTransport(p, mode)
			images = transport.requests
			return { ...transport, offlineTurn: assistant }
		},
	)
})

it('W2：失败事项开着时，用户放弃一张、再直接采用这张被放弃的图，事项结案、文件都在', async () => {
	await replayScenario(
		async (h, p, _b, mode) => {
			const assetId = 'cg-bridge'
			pending(p, assetId)
			await scene(p, '@cg cg-bridge\n: 夜雨。 #1111')
			await plan(h, p)
			await start(h)
			const { item, binding } = await failure(h, assetId)
			await h.call('crew.stop', { workId })
			const { session } = await h.call('session.open', {
				workId,
				role: 'painter',
				anchorKind: 'chapter',
				anchorId: 'ch-1',
			})
			const tool = createArtPaintTool({
				project: p,
				workId,
				volumeId,
				sessionId: session.sessionId,
				role: 'painter',
				imageEngine: artTransport(p, mode, () => 'draw').imageEngine,
			})
			const args = {
				assetId,
				kind: 'cg' as const,
				subject: '桥上夜雨',
				pose: '静止',
				mood: '平静',
			}
			const drawn = await tool.execute('manual-1', args)
			const second = await tool.execute('manual-2', args)
			const [first, other] = [drawn, second].map((r) =>
				String(r.details?.versionId),
			)
			const rejected = await h.call('bibleAssets.rejectCandidate', {
				workId,
				assetId,
				candidateId: first,
				reason: '颜色太灰',
			})
			expect(rejected).toMatchObject({
				state: 'rejected',
				reason: '用户放弃：颜色太灰',
				number: 1,
			})
			await h.call('bibleAssets.adoptCandidate', {
				workId,
				assetId,
				candidateId: first,
				targetRevision: binding.expectedRevision,
			})
			const { items } = await h.call('crew.items', { workId })
			expect(items.find((i) => i.itemId === item.itemId)).toBeUndefined()
			const candidates = listAssetCandidates(p, workId, assetId)
			expect(
				candidates.map((c) => [c.candidateId, c.state === 'adopted']),
			).toEqual([
				[first, true],
				[other, false],
			])
			for (const c of candidates) expect(await p.exists(c.filePath)).toBe(true)
			await expect(
				h.call('bibleAssets.rejectCandidate', {
					workId,
					assetId,
					candidateId: first,
				}),
			).rejects.toThrow('当前采用的图')
		},
		(p, _b, mode) => ({ ...artTransport(p, mode), offlineTurn: assistant }),
	)
})
