import { randomUUID } from 'node:crypto'
import { projectFiles } from '@novelive/format/model'
import sharp from 'sharp'
import { expect, it } from 'vitest'
import {
	type ContentRef,
	commands,
} from '../../../packages/creator/src/contract'
import type { DecisionSelection } from '../../../packages/creator/src/contract/decisions'
import {
	createAssetCandidateGroup,
	getAssetCandidateGroup,
	listAssetCandidates,
	registerPainterCandidate,
	rejectCandidateByUser,
} from '../../../packages/creator/src/domain/assets'
import {
	addWaitingCandidate,
	settleMovedPictures,
} from '../../../packages/creator/src/domain/gates'
import type { DomainProject } from '../../../packages/creator/src/domain/project'
import {
	bindDecision,
	type Harness,
	noChapterModel,
	prepareVisualResult,
	replayScenario,
	volumeId,
} from '../../fixtures/crew-decisions'
import { workB, workA as workId } from '../../fixtures/work-packages/series'
import { scanDtoForLeaks } from '../leak-scan'

async function approveOutline(h: Harness) {
	const item = await h.item()
	expect(item.decisionRef.decisionKind).toBe('outline')
	const shape = await h.call('workflow.outline.get', { workId })
	return h.call(
		'session.proposal.resolve',
		bindDecision(item.decisionRef, { baseRevisions: shape.baseRevisions }),
	)
}
const visual = 'first_chapter_visual'
async function styleGate(h: Harness, project: DomainProject) {
	await prepareVisualResult({ project, workId, volumeId })
	const plan = await h.call('workflow.update', {
		workId,
		scopeKind: 'work',
		steps: [...noChapterModel],
	})
	expect(plan.manualChecks).toEqual({
		outline: true,
		illustrations: true,
		style: true,
		characters: true,
		firstChapter: true,
	})
	expect(plan.planRevision).toHaveLength(64)
	expect(plan.sourceRevisions.length).toBeGreaterThan(0)
	await h.call('crew.start', { workId })
	await h.idle()
	expect(h.requests).toHaveLength(1)
	await approveOutline(h)
	await h.idle()
	const item = await h.item()
	expect(item.decisionRef.decisionKind).toBe('choose_style')
	return item
}
function image(rgb: string) {
	return sharp({
		create: { width: 32, height: 40, channels: 3, background: rgb },
	})
		.png()
		.toBuffer()
}
async function outfits(
	project: DomainProject,
	styleRef: ContentRef,
	ids: string[],
) {
	const groupId = createAssetCandidateGroup(project, workId, ids)
	for (const assetId of ids) {
		const [characterId, outfitId] = assetId.split('/')
		for (const color of ['#234567', '#3977a6', '#cef19a']) {
			await registerPainterCandidate(project, {
				workId,
				volumeId,
				assetId,
				kind: 'character',
				groupId,
				metadata: { characterId, outfitId },
				imageData: await image(color),
				inspectionSummary: '监修已核对',
				styleRef,
			})
		}
	}
	return groupId
}
async function decideStyle(h: Harness, project: DomainProject) {
	const item = await styleGate(h, project)
	await h.call('crew.stop', { workId })
	const command = bindDecision(item.decisionRef, {
		assetId: 'main_visual',
		candidateId: item.decisionRef.orderedCandidateIds?.[0] ?? '',
	})
	await expect(
		h.call('session.proposal.resolve', { ...command, expectedRevision: 1234 }),
	).rejects.toThrow()
	await expect(
		h.call('session.proposal.resolve', {
			...command,
			target: { ...command.target, id: 'another' },
		}),
	).rejects.toThrow()
	await expect(
		h.call('session.proposal.resolve', { ...command, partId: 'another' }),
	).rejects.toThrow()
	await expect(
		h.call('session.proposal.resolve', {
			...command,
			selection: { assetId: 'main_visual', candidateId: 'other' },
		}),
	).rejects.toThrow()
	expect(project.store.getProposal(command.proposalId)?.status).toBe('pending')
	const { receipt } = await h.call('session.proposal.resolve', command)
	expect(receipt).toMatchObject({
		status: 'held',
		summary: '继续制作后执行',
		acceptedSelection: command.selection,
	})
	const ref = project.store.getAsset(workId, 'main_visual')?.currentContent
	if (!ref) throw new Error('没有落盘的正式画风。')
	expect(receipt.writes[0].contentRef).toEqual(ref)
	return ref
}

it('B04 / B07 / C15 / S26：三组门禁，角色＋造型各自提交；切页不改起草时的对象，口头与按钮只落一次', async () => {
	expect(Object.hasOwn(commands, ['canvas', 'confirm'].join('.'))).toBe(false)
	await replayScenario(async (h, p) => {
		const styleRef = await decideStyle(h, p)
		const ids = ['rin/coat/neutral', 'rin/skirt/neutral', 'yuki/coat/neutral']
		const group = await outfits(p, styleRef, ids)
		await h.call('crew.resume', { workId })
		await h.idle()
		const review = await h.item()
		const canvas = await h.call('canvas.get', { workId, itemId: review.itemId })
		const parts =
			canvas.requiredParts?.filter((part) => part.kind === 'outfit') ?? []
		expect(new Set(parts.map((part) => part.proposalId)).size).toBe(3)
		expect(
			parts.map((part) => `${part.characterId}/${part.outfitId}`).sort(),
		).toEqual(['rin/coat', 'rin/skirt', 'yuki/coat'])
		for (const part of parts) {
			expect(part.inspection).toBe('passed')
			expect(part.styleRef).toEqual(styleRef)
			expect(part.candidates).toHaveLength(3)
			expect(
				part.candidates.every(
					(c) => c.assetId === part.target.id && c.groupId === group,
				),
			).toBe(true)
		}
		expect((await h.call('crew.items', { workId })).actionableCount).toBe(1)
		const ref = parts[0].decisionRef,
			next = parts[1].decisionRef
		if (!ref || !next) throw new Error('缺少两个造型的决定。')
		const sessionId = review.sessionId
		const key = {
			workId,
			kind: 'session' as const,
			ownerId: sessionId,
			baseRevision: ref.resultRevision,
			partId: ref.partId,
		}
		const { draft } = await h.call('crew.draft.put', {
			...key,
			content: {
				text: '第三张',
				decisionRef: ref,
				page: { view: 'review', workId },
			},
		})
		const switched = await h.call('crew.draft.put', {
			...key,
			content: {
				text: '第三张',
				decisionRef: next,
				page: { view: 'assets', workId },
			},
		})
		expect(switched.draft.content.decisionRef).toEqual(ref)
		const wrongStyle = {
			assetId: ref.target.id,
			candidateId: parts[0].candidates[2].candidateId,
			styleRef: { ...styleRef, contentId: 'old' },
		}
		await expect(
			h.call('session.proposal.resolve', bindDecision(ref, wrongStyle)),
		).rejects.toThrow()
		await expect(
			h.call(
				'session.proposal.resolve',
				bindDecision(ref, {
					...wrongStyle,
					styleRef,
					candidateId: parts[1].candidates[0].candidateId,
				}),
			),
		).rejects.toThrow()
		const selection = { ...wrongStyle, styleRef }
		const sent = await h.call('session.send', {
			workId,
			sessionId,
			draft: {
				draftId: draft.draftId,
				partId: ref.partId,
				baseRevision: key.baseRevision,
			},
		})
		expect(sent.entry.decisionRef).toEqual(ref)
		const button = await h.call(
			'session.proposal.resolve',
			bindDecision(ref, selection),
		)
		expect(button.receipt.acceptedSelection).toEqual(selection)
		expect(button.receipt.remainingItemIds).toEqual([review.itemId])
		expect(button.receipt.executionIds).toEqual([])
		expect(button.receipt.resultRoute.resultRef?.contentRef).toEqual(
			p.store.getAsset(workId, ref.target.id)?.currentContent,
		)
		expect(p.store.getAsset(workId, ref.target.id)?.revision).toBe(2)
		expect(p.store.getProposal(next.proposalId)?.status).toBe('pending')
		expect(
			p.database
				.prepare('SELECT source_entry_id FROM decision WHERE proposal_id=?')
				.all(ref.proposalId),
		).toEqual([{ source_entry_id: sent.entry.entryId }])
		expect(getAssetCandidateGroup(p, workId, group).state).toBe('pending')
		expect(h.requests).toHaveLength(1)
		for (const part of parts.slice(1)) {
			if (!part.decisionRef) throw new Error('造型没有独立提案。')
			const pick = {
				assetId: part.target.id,
				candidateId: part.candidates[0].candidateId,
				styleRef,
			}
			const command = bindDecision(part.decisionRef, pick)
			const [a, b] = await Promise.all([
				h.call('session.proposal.resolve', command),
				h.call('session.proposal.resolve', command),
			])
			expect(a.receipt.decisionId).toEqual(b.receipt.decisionId)
			expect(a.receipt.writes).toEqual(b.receipt.writes)
			expect(p.store.getAsset(workId, part.target.id)?.revision).toBe(2)
		}
		expect(getAssetCandidateGroup(p, workId, group).state).toBe('closed')
		await h.idle()
		const play = await h.item()
		expect(play.decisionRef.decisionKind).toBe('playtest')
		const publication = (
			await h.call('canvas.get', { workId, itemId: play.itemId })
		).activePart?.publicationId
		if (!publication) throw new Error('缺少实际发布的首章。')
		await expect(
			h.call(
				'session.proposal.resolve',
				bindDecision(play.decisionRef, { publicationId: 'earlier' }),
			),
		).rejects.toThrow()
		await h.call(
			'session.proposal.resolve',
			bindDecision(play.decisionRef, { publicationId: publication }),
		)
		await h.idle()
		expect(
			p.database
				.prepare(
					'SELECT step_id,status FROM workflow_gate WHERE work_id=? ORDER BY rowid',
				)
				.all(workId),
		).toEqual(
			['outline', visual, 'ch1_playtest'].map((step_id) => ({
				step_id,
				status: 'completed',
			})),
		)
		expect((await h.call('crew.items', { workId })).actionableCount).toBe(0)
		expect(
			h.events.some(
				(e) =>
					e.type === 'crew.decisionChanged' && e.payload.status === 'executed',
			),
		).toBe(true)
		expect(
			h.events.some(
				(e) =>
					e.type === 'crew.itemsChanged' &&
					e.payload.removedIds.includes(review.itemId),
			),
		).toBe(true)
	})
})

it('S28：退回意见留在原版；同一事项和造型收到新提案，旧消息或旧修订不能放行', async () => {
	await replayScenario(async (h, p) => {
		const styleRef = await decideStyle(h, p)
		const id = 'rin/coat/neutral'
		const group = await outfits(p, styleRef, [id])
		await h.call('crew.resume', { workId })
		await h.idle()
		const first = await h.item()
		await h.call('crew.stop', { workId })
		const reject = {
			...bindDecision(first.decisionRef),
			decision: 'return' as const,
		}
		await expect(h.call('session.proposal.resolve', reject)).rejects.toThrow()
		await h.call('session.proposal.resolve', {
			...reject,
			reason: '衣袖再短一点',
		})
		expect(getAssetCandidateGroup(p, workId, group).state).toBe('closed')
		expect(p.store.getProposal(reject.proposalId)?.status).toBe('rejected')
		expect(
			p.database
				.prepare('SELECT reason FROM decision WHERE proposal_id=?')
				.get(reject.proposalId)?.reason,
		).toBe('衣袖再短一点')
		await outfits(p, styleRef, [id])
		await h.call('crew.resume', { workId })
		await h.idle()
		const current = await h.item()
		expect(current.itemId).toBe(first.itemId)
		expect(current.partId).toBe(first.partId)
		expect(current.proposalId).not.toBe(first.proposalId)
		expect(Number(current.decisionRef.resultRevision)).toBeGreaterThan(
			Number(first.decisionRef.resultRevision),
		)
		await expect(
			h.call('session.send', {
				workId,
				sessionId: first.sessionId,
				text: '第一张',
				decisionRef: first.decisionRef,
			}),
		).rejects.toThrow()
		expect(p.store.getProposal(current.decisionRef.proposalId)?.status).toBe(
			'pending',
		)
		await h.call('crew.stop', { workId })
		const selectedCandidateId = current.decisionRef.orderedCandidateIds?.[1]
		const sent = await h.call('session.send', {
			workId,
			sessionId: first.sessionId,
			text: '就这张',
			page: { view: 'library', workId },
			decisionRef: { ...current.decisionRef, selectedCandidateId },
		})
		expect(sent.entry.decisionRef?.proposalId).toBe(current.proposalId)
		expect(p.store.getAsset(workId, id)?.status).toBe('drawn')
		expect(
			p.database
				.prepare(
					"SELECT json_extract(selection,'$.candidateId') AS id FROM decision WHERE proposal_id=?",
				)
				.get(current.decisionRef.proposalId)?.id,
		).toBe(selectedCandidateId)
	})
})

it('S27 / C21：图号、引语、否定、条件和跨作引用不认领整批返工，改画面必须核对失败身份和计划修订', async () => {
	await replayScenario(async (h, p) => {
		const { session } = await h.call('session.open', {
			workId,
			role: 'producer',
			anchorKind: 'work',
			anchorId: workId,
		})
		const sessionId = session.sessionId
		const { asset } = await prepareVisualResult({
			project: p,
			workId,
			volumeId,
		})
		const issue = (
			proposalId: string,
			actionKind: string,
			payload: Record<string, unknown>,
		) =>
			p.store.createProposal({
				proposalId,
				workId,
				sessionId,
				targetKind: 'asset',
				targetId: asset.assetId,
				targetRevision: asset.revision,
				actionKind,
				summary: { title: '同名决定', payload },
			})
		issue('batch', 'batch_redraw', {
			batchId: 'real-batch',
			groupId: 'group-b',
		})
		issue('visual', 'art.desensitize', {
			assetId: asset.assetId,
			failedAttemptId: 'attempt-b',
			planRevision: 'plan-2',
			proposedVisual: '改为无人的石桥',
		})
		const batch = await h.call('crew.item', { workId, itemId: 'batch' })
		const redraw = await h.call('crew.item', { workId, itemId: 'visual' })
		expect(batch.groupId).toBe('group-b')
		expect(redraw.failedAttemptId).toBe('attempt-b')
		await expect(
			h.call('crew.item', { workId: workB, itemId: 'batch' }),
		).rejects.toThrow()
		const ref = batch.decisionRef
		if (!ref || !redraw.decisionRef) throw new Error('缺少改画面决定。')
		for (const text of [
			'第三张',
			'同意',
			'不同意执行这批返工',
			'如果我同意执行这批返工呢？',
			'“同意执行这批返工”',
			'以前同意执行这批返工',
		]) {
			await h.call('session.send', {
				workId,
				sessionId,
				text,
				decisionRef: ref,
			})
			await h.settled()
			expect(p.store.getProposal('batch')?.status).toBe('pending')
		}
		expect(h.requests).toHaveLength(6)
		const malformed: DecisionSelection[] = [
			{ assetId: asset.assetId, candidateId: 'image-3' },
			{ batchId: 'other', choice: 'execute' },
			{ batchId: 'real-batch', choice: 'finish_old' },
		]
		for (const s of malformed)
			await expect(
				h.call('session.proposal.resolve', bindDecision(ref, s)),
			).rejects.toThrow()
		const plan = {
			assetId: asset.assetId,
			failedAttemptId: 'attempt-b',
			planRevision: 'plan-2',
		}
		for (const mismatch of [
			{ failedAttemptId: 'old' },
			{ planRevision: 'earlier' },
			{ assetId: 'unknown' },
		]) {
			await expect(
				h.call(
					'session.proposal.resolve',
					bindDecision(redraw.decisionRef, { ...plan, ...mismatch }),
				),
			).rejects.toThrow()
		}
		expect(
			p.database.prepare('SELECT count(*) AS n FROM decision').get()?.n,
		).toBe(0)
		await h.call('crew.stop', { workId })
		const res = await h.call(
			'session.proposal.resolve',
			bindDecision(ref, { batchId: 'real-batch', choice: 'execute' }),
		)
		expect(res.receipt.status).toBe('held')
		await expect(
			h.call(
				'session.proposal.resolve',
				bindDecision(redraw.decisionRef, plan),
			),
		).rejects.toThrow()
		expect(p.store.getAsset(workId, asset.assetId)?.revision).toBe(
			asset.revision + 1,
		)
	})
})

it('R:619 / R:620：改写、候选、标记按原 pendingId 各计一项，保留原场定位与选择入口', async () => {
	await replayScenario(async (h, p) => {
		const { session } = await h.call('session.open', {
			workId,
			role: 'producer',
			anchorKind: 'work',
			anchorId: workId,
		})
		await h.call('session.send', {
			workId,
			sessionId: session.sessionId,
			text: '对照当前选场和标记。',
		})
		await h.settled()
		const db = p.database
		const add = db.prepare(
			'INSERT INTO pending_action(pending_id,work_id,kind,chapter_id,scene_id,asset_id,payload,created_at) VALUES(?,?,?,?,?,?,?,?)',
		)
		add.run(
			'edit',
			workId,
			'rewrite',
			'ch-1',
			'scene-a',
			null,
			JSON.stringify({ proposalId: 'rewrite-a' }),
			1,
		)
		add.run(
			'art',
			workId,
			'candidates',
			'ch-1',
			null,
			'rin',
			JSON.stringify({ groupId: 'group-rin', candidateIds: ['a', 'b'] }),
			2,
		)
		add.run('mark', workId, 'custom-mark', 'ch-1', null, null, '{}', 3)
		const rows = await h.call('crew.items', {
			workId,
			chapterId: 'ch-1',
			limit: 2,
		})
		expect(rows.actionableCount).toBe(3)
		expect(
			rows.items.map((i) => [i.itemId, i.sourceKind, i.target.id]),
		).toEqual([
			['edit', 'rewrite', 'scene-a'],
			['art', 'candidates', 'rin'],
		])
		expect(rows.items[1].groupId).toBe('group-rin')
		expect(rows.items[0].actions).toEqual(['review'])
		expect(rows.items[0].ownerRoute).toEqual({
			view: 'editor',
			workId,
			itemId: 'edit',
		})
		const next = await h.call('crew.items', {
			workId,
			cursor: rows.nextCursor ?? '',
		})
		expect(next.items.map((i) => i.sourceKind)).toEqual(['custom-mark'])
		await h.restart()
		expect(
			(await h.call('crew.items', { workId })).items.map((i) => i.itemId),
		).toEqual(['edit', 'art', 'mark'])
		db.prepare("DELETE FROM pending_action WHERE pending_id='edit'").run()
		expect((await h.call('crew.items', { workId })).actionableCount).toBe(2)
		expect((await h.call('crew.item', { workId, itemId: 'edit' })).status).toBe(
			'resolved',
		)
		expect(h.requests).toHaveLength(1)
	})
})
it('K1 / K5 只有完整 UUID 机器句柄可作定位；标题、摘要及混合文本仍全量扫描', () => {
	const id = randomUUID()
	expect(
		scanDtoForLeaks({
			gateId: id,
			partId: id,
			blockingItemIds: [id],
			activeTaskIds: [id],
		}),
	).toEqual([])
	expect(
		scanDtoForLeaks({
			title: id,
			summary: id,
			gateId: `待确认 ${id}`,
			partId: `${id} 说明`,
			blockingItemIds: [id, `作品 ${id}`],
			activeTaskIds: [`任务 ${id}`],
		}),
	).toHaveLength(6)
})

it.each([
	['claimed', 'written'],
	['written', 'scheduled'],
] as const)(
	'S29：在 %s 后断电，重启只补缺失阶段且文件、领域修订和执行身份一致',
	async (state, failAt) => {
		await replayScenario(async (h, p) => {
			await h.call('crew.start', { workId })
			await h.idle()
			const review = await h.item()
			await h.call('crew.stop', { workId })
			const selection = {
				baseRevisions: [{ workId, outlineRevision: 1 }],
				renames: [
					{ workId, kind: 'chapter' as const, id: 'ch-1', title: '雾中庭院' },
				],
			}
			const command = bindDecision(review.decisionRef, selection)
			p.database.exec(
				"CREATE TRIGGER power_loss BEFORE UPDATE OF state ON decision WHEN NEW.state='" +
					failAt +
					"' BEGIN SELECT RAISE(ABORT,'本轮断电'); END",
			)
			await expect(
				h.call('session.proposal.resolve', command),
			).rejects.toThrow()
			p.database.exec('DROP TRIGGER power_loss')
			const interrupted = p.database
				.prepare('SELECT state,selection FROM decision WHERE decision_id=?')
				.get(command.decisionId)
			expect(interrupted?.state).toBe(state)
			expect(JSON.parse(String(interrupted?.selection))).toEqual(selection)
			expect(p.store.getChapter(workId, 'ch-1')?.title).toBe(
				state === 'written' ? '雾中庭院' : '雨中庭院 1',
			)
			await h.restart()
			const first = await h.call('crew.decision', {
				workId,
				decisionId: command.decisionId,
			})
			expect(first.acceptedSelection).toEqual(selection)
			expect(first.writes.filter((w) => w.kind === 'outline')).toEqual([
				{ kind: 'outline', id: workId, revision: 2 },
			])
			expect(first.executionIds).toHaveLength(1)
			expect(p.store.getChapter(workId, 'ch-1')?.title).toBe('雾中庭院')
			expect(
				(
					await p.read(
						projectFiles.chapter({ workId, volumeId, chapterId: 'ch-1' }),
					)
				).title,
			).toBe('雾中庭院')
			const second = await h.call('session.proposal.resolve', {
				...command,
				decisionId: randomUUID(),
			})
			expect(second.receipt).toEqual(first)
			await h.restart()
			expect(
				(
					await h.call('crew.decision', {
						workId,
						decisionId: command.decisionId,
					})
				).executionIds,
			).toEqual(first.executionIds)
			expect(
				p.database.prepare('SELECT count(*) AS n FROM decision').get()?.n,
			).toBe(1)
			expect(
				p.database.prepare('SELECT count(*) AS n FROM file_write_intent').get()
					?.n,
			).toBe(0)
			expect(
				(await h.call('workflow.outline.get', { workId })).baseRevisions[0]
					.outlineRevision,
			).toBe(2)
			expect(h.requests).toHaveLength(1)
		})
	},
)

it('画风定下后改设定或目录让作品版本变了，接着审造型，不重新追问画风', async () => {
	await replayScenario(async (h, p) => {
		const styleRef = await decideStyle(h, p)
		p.store.bumpWorkRevision(workId)
		await outfits(p, styleRef, [
			'rin/coat/neutral',
			'rin/skirt/neutral',
			'yuki/coat/neutral',
		])
		await h.call('crew.resume', { workId })
		await h.idle()
		expect((await h.item()).decisionRef.decisionKind).toBe('choose_outfit')
	})
})

it('等确认时又画的图一并可选；直接换上就算定稿，全放弃就退回去重画', async () => {
	await replayScenario(async (h, p) => {
		const styleRef = await decideStyle(h, p)
		const ids = ['rin/coat/neutral', 'rin/skirt/neutral', 'yuki/coat/neutral']
		await outfits(p, styleRef, ids)
		await h.call('crew.resume', { workId })
		await h.idle()
		const first = await h.item()
		const drawn = listAssetCandidates(p, workId, ids[0])
		const { filePath, targetRevision } = drawn[0]
		const again = await registerPainterCandidate(p, {
			workId,
			volumeId,
			kind: 'character',
			assetId: ids[0],
			imageData: await p.readFile(filePath),
			styleRef,
			targetRevision,
		})
		addWaitingCandidate(p, again.candidate)
		expect((await h.item()).decisionRef.orderedCandidateIds).toEqual([
			...drawn.map((c) => c.candidateId),
			again.candidate.candidateId,
		])

		await h.call('bibleAssets.adoptCandidate', {
			workId,
			assetId: ids[0],
			candidateId: again.candidate.candidateId,
			targetRevision,
		})
		expect(p.store.getProposal(first.decisionRef.proposalId)?.status).toBe(
			'executed',
		)
		const second = await h.item()
		expect(second.target.id).toBe(ids[1])

		for (const { candidateId } of listAssetCandidates(p, workId, ids[1]))
			rejectCandidateByUser(p, { workId, assetId: ids[1], candidateId })
		expect(settleMovedPictures(p, workId)).toBe(false)
		expect((await h.item()).target.id).toBe(ids[2])
	})
})

it('B04：等画风时关掉人工确认，继续采用并生产，不沿用旧提案', async () => {
	await replayScenario(async (h, p) => {
		const old = await styleGate(h, p)
		const styleStep = {
			stepId: visual,
			role: 'painter' as const,
			enabled: true,
			gate: 'auto' as const,
			confirmCharacters: true,
		}
		const plan = await h.call('workflow.update', {
			workId,
			scopeKind: 'work',
			steps: [...noChapterModel, styleStep],
		})
		expect(plan.manualChecks).toMatchObject({ style: false, characters: true })
		await h.idle()
		expect(p.store.getProposal(old.decisionRef.proposalId)?.status).toBe(
			'expired',
		)
		expect(
			(await h.call('crew.item', { workId, itemId: old.itemId })).status,
		).toBe('superseded')
		await expect(
			h.call(
				'session.proposal.resolve',
				bindDecision(old.decisionRef, {
					assetId: 'main_visual',
					candidateId: old.decisionRef.orderedCandidateIds?.[0] ?? '',
				}),
			),
		).rejects.toThrow()
		const asset = p.store.getAsset(workId, 'main_visual')
		if (!asset?.currentContent) throw new Error('自动门禁没有采用正式画风。')
		expect(asset.revision).toBe(2)
		expect((await h.item()).decisionRef.decisionKind).toBe('playtest')
		const actual = await h.call('workflow.stage.get', { workId })
		expect(actual.stages[3]).toMatchObject({
			status: 'completed',
			results: [{ revision: asset.revision, contentRef: asset.currentContent }],
		})
		expect(h.requests).toHaveLength(1)
	})
})
