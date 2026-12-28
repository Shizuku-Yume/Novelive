import { expect, it } from 'vitest'
import {
	appliedReview,
	bindAppliedReview,
	recordReviewRecovery,
	resumeAppliedReview,
} from '../../../packages/creator/src/crew/workflow/review-recovery'
import {
	ExecutionStore,
	productionDemand,
	requestTask,
} from '../../../packages/creator/src/domain/execution'
import {
	decisionRefFor,
	readItem,
} from '../../../packages/creator/src/domain/items'
import type { DomainProject } from '../../../packages/creator/src/domain/project'
import {
	freezeLegacy,
	planDispatch,
} from '../../../packages/creator/src/domain/rework'
import {
	readChapterScripts,
	saveSceneScript,
} from '../../../packages/creator/src/domain/script'
import { bindDecision, replayScenario } from '../../fixtures/crew-decisions'
import { kernelSse, kernelSseTurn, textSse } from '../../fixtures/kernel-sse'
import {
	artTransport,
	assistant,
	chapterId,
	picture,
	sceneId,
	upload,
	volumeId,
	workId,
} from '../../fixtures/v8-k6'
import {
	type Recording,
	recorded,
	writerReply,
} from '../../fixtures/writer-runtime'

const ref = { workId, volumeId, chapterId }
const stageIssue = '夜景舞台缺少背景与站位'
const stageGuidance = '请导演补夜景背景并重排站位。'
const textFixGuidance = '在雨声旁补一句雨下得更密了。'
const waitReason = '本章有待处理的舞台或画面返工。'

const isReview = (r: Recording) =>
	Boolean(r.body.tools?.some((t) => t.function.name === 'review_submit'))
const isWriterTurn = (r: Recording) =>
	JSON.stringify(r.body.messages[0]).includes('Writer）')
const isRevision = (r: Recording) =>
	Boolean(r.body.tools?.some((t) => t.function.name === 'edit_scene'))
const editLine = (newLine: string) =>
	kernelSse('edit_scene', {
		chapterId,
		sceneId,
		mode: 'replace_lines',
		edits: [{ lineId: 'aaaa', newLine }],
	})
const hasToolResult = (r: Recording) => r.body.messages.at(-1)?.role === 'tool'

const downstream = {
	name: 'crew_propose_downstream',
	args: {
		actionKind: 'restage_chapter',
		targetKind: 'chapter',
		targetId: chapterId,
		title: '请重排夜景舞台',
		reason: '夜景缺少背景与站位，需要导演补齐舞台调度。',
		affectedTargets: [chapterId],
	},
}

function approveBatch(project: DomainProject, proposalId: string) {
	const decision = decisionRefFor(project, workId, proposalId)
	if (!decision) throw new Error('缺少返工决定')
	return bindDecision(decision, { batchId: proposalId, choice: 'execute' })
}

function directorReply(r: Recording) {
	if (!r.body.tools?.some((t) => t.function.name === 'art_direct')) return
	if (!hasToolResult(r)) return kernelSse('script_read_chapter', { chapterId })
	const id = /--- 场景 ([0-9a-f]{8})：/.exec(
		JSON.stringify(r.body.messages.at(-1)),
	)?.[1]
	if (!id) return textSse('夜景已补齐。')
	return kernelSse('art_direct', {
		chapterId,
		summary: '雨夜用远景交代环境，让人物的动作成为画面重点。',
		scenes: [
			{
				sceneId: id,
				directives: [{ atLineId: '', op: 'cg', asset: 'cg-bridge' }],
			},
		],
	})
}

it('纯舞台：review_submit revise + 下游提案不交编剧，停机待确认，改舞台后继续复审', () => {
	let decisions = 0
	return recorded(
		async ({ call, project, configure, start, requests }) => {
			await configure({ review: true })
			await call('bibleAssets.replaceUpload', {
				workId,
				assetId: 'cg-bridge',
				anchorId: chapterId,
				targetRevision: 0,
				kind: 'cg',
				dataBase64: (await picture('blue')).toString('base64'),
			})
			const first = await start()
			expect(first, JSON.stringify(first)).toMatchObject({
				state: 'needs_attention',
				reason: waitReason,
			})
			const pending = project.store
				.listProposals(workId)
				.filter((p) => p.actionKind === 'restage_chapter')
			expect(pending).toHaveLength(1)
			expect(pending[0].status).toBe('pending')
			const item = (await call('crew.items', { workId })).items.find(
				(i) => i.sourceKind === 'review_recovery',
			)
			expect(item).toMatchObject({
				status: 'open',
				reason: waitReason,
				impact: '请在制片会话确认返工，应用修改后继续复审。',
				ownerRoute: { view: 'review_downstream' },
				actions: ['resume'],
				chapterId,
			})
			if (!item) throw new Error('缺少复审恢复事项')

			const writers = requests.filter(isWriterTurn)
			expect(writers.length).toBeGreaterThan(0)
			expect(
				requests.some(
					(r) =>
						isWriterTurn(r) &&
						JSON.stringify(r.body.messages).includes(stageIssue),
				),
			).toBe(false)

			// 剧本未变就直接继续：不重跑审校结论，更不会交编剧重写。
			const noop = await call('crew.resume', { workId })
			expect(noop.resumed).toBe(false)
			expect(requests.filter(isWriterTurn)).toHaveLength(writers.length)

			const batchId = pending[0].proposalId
			await call('session.proposal.resolve', approveBatch(project, batchId))
			await expect
				.poll(
					async () =>
						(await call('crew.rework.get', { workId, batchId })).status,
					{ timeout: 12000 },
				)
				.toBe('success')
			expect(
				(await readChapterScripts(project, ref)).scenes[0].source,
			).toContain('@cg cg-bridge')
			expect(readItem(project, workId, item.itemId).status).toBe('open')
			const resumed = await call('crew.resume', { workId })
			expect(resumed.resumed).toBe(true)
			await expect
				.poll(async () => (await call('crew.queue', {})).activeWorkId, {
					timeout: 12000,
				})
				.toBeNull()
			expect(project.store.getChapter(workId, chapterId)?.published).toBe(true)
			expect(decisions).toBe(2)
			expect(requests.filter(isWriterTurn)).toHaveLength(writers.length)
		},
		(r) => {
			if (isReview(r)) {
				if (hasToolResult(r)) return textSse('已提交本轮审校结论。')
				decisions++
				if (decisions === 1)
					return kernelSseTurn('提交审校结论与下游确认提案。', [
						{
							name: 'review_submit',
							args: {
								chapterId,
								verdict: 'revise',
								summary: '台词基本通过，但夜景舞台未配置。',
								issues: [
									{
										category: 'formatting',
										severity: 'minor',
										description: stageIssue,
										suggestion: stageGuidance,
									},
								],
							},
						},
						downstream,
					])
				return kernelSse('review_submit', {
					chapterId,
					verdict: 'pass',
					summary: '已与原文核对。',
					issues: [],
				})
			}
			return directorReply(r) ?? writerReply(r)
		},
	)
})

it('混合：退回单 + 下游提案只把退回单的意见交给编剧，改稿后下游提案仍对齐新 revision', () => {
	let decisions = 0
	return recorded(
		async ({ call, project, configure, requests, start }) => {
			await configure({ review: true })
			const first = await start()
			expect(first, JSON.stringify(first)).toMatchObject({ state: 'done' })
			const revised = requests.find(
				(r) =>
					isRevision(r) &&
					JSON.stringify(r.body.messages).includes(textFixGuidance),
			)
			if (!revised) throw new Error('编剧没有收到退回单的修改要求')
			const task = JSON.stringify(revised.body.messages)
			expect(task).toContain(textFixGuidance)
			expect(task).not.toContain(stageIssue)
			expect(task).not.toContain(stageGuidance)
			expect(decisions).toBe(3)

			const proposal = project.store
				.listProposals(workId)
				.find((p) => p.actionKind === 'restage_chapter')
			const chapter = project.store.getChapter(workId, chapterId)
			expect(proposal?.status).toBe('pending')
			expect(proposal?.targetRevision).toBe(chapter?.revision)
			if (!proposal || !chapter) throw new Error('缺少本次待确认的返工')

			// 实际批准也读 rework_target/frozenTargets 的 frozen inputRef；
			// 不能只把 proposal 卡上的 revision 改齐，执行时却仍旧失效。
			const resolution = await call(
				'session.proposal.resolve',
				approveBatch(project, proposal.proposalId),
			)
			expect(resolution.receipt.acceptedSelection).toEqual({
				batchId: proposal.proposalId,
				choice: 'execute',
			})
		},
		(r) => {
			if (isReview(r)) {
				if (hasToolResult(r)) return textSse('已提交本轮审校结论。')
				decisions++
				if (decisions === 1)
					return kernelSseTurn('需要改稿并提请下游重排。', [
						{
							name: 'review_submit',
							args: {
								chapterId,
								verdict: 'revise',
								summary: stageGuidance,
								issues: [
									{
										category: 'formatting',
										severity: 'minor',
										description: stageIssue,
										suggestion: stageGuidance,
									},
								],
							},
						},
						{
							name: 'review_return_to_writer',
							args: {
								chapterId,
								summary: '对白需要补充环境声。',
								requiredFixes: [
									{
										sceneId: '12345678',
										lineId: 'aaaa',
										issue: '台词少了环境声',
										guidance: textFixGuidance,
									},
								],
							},
						},
						downstream,
					])
				if (decisions === 2)
					return kernelSse('review_submit', {
						chapterId,
						verdict: 'revise',
						summary: '再改一句。',
						issues: [
							{
								category: 'character_voice',
								severity: 'minor',
								description: '雨声仍太轻。',
								suggestion: '改成雨声更密了。',
							},
						],
					})
				return kernelSse('review_submit', {
					chapterId,
					verdict: 'pass',
					summary: '已与原文核对。',
					issues: [],
				})
			}
			if (isRevision(r)) {
				if (hasToolResult(r)) return textSse('已按意见修改。')
				return editLine(
					JSON.stringify(r.body.messages).includes('雨声仍太轻')
						? ': 雨中，雨声更密了。'
						: ': 雨中，雨声更近了。',
				)
			}
			return directorReply(r) ?? writerReply(r)
		},
	)
})

it('普通文本：没有下游提案时 review_submit.issues 仍兜底交给编剧返修', () => {
	let decisions = 0
	return recorded(
		async ({ configure, requests, start }) => {
			await configure({ review: true })
			const first = await start()
			expect(first, JSON.stringify(first)).toMatchObject({ state: 'done' })
			const revised = requests.find(
				(r) =>
					isRevision(r) &&
					JSON.stringify(r.body.messages).includes(textFixGuidance),
			)
			if (!revised) throw new Error('编剧没有收到 review_submit 的问题')
			expect(JSON.stringify(revised.body.messages)).toContain(stageIssue)
			expect(JSON.stringify(revised.body.messages)).toContain(textFixGuidance)
		},
		(r) => {
			if (isReview(r)) {
				if (hasToolResult(r)) return textSse('已提交本轮审校结论。')
				decisions++
				if (decisions === 1)
					return kernelSseTurn('请编剧修正台词。', [
						{
							name: 'review_submit',
							args: {
								chapterId,
								verdict: 'revise',
								summary: '台词仍需调整。',
								issues: [
									{
										category: 'character_voice',
										severity: 'minor',
										description: stageIssue,
										suggestion: textFixGuidance,
									},
								],
							},
						},
					])
				return kernelSse('review_submit', {
					chapterId,
					verdict: 'pass',
					summary: '已与原文核对。',
					issues: [],
				})
			}
			if (isRevision(r))
				return hasToolResult(r)
					? textSse('已按意见修改。')
					: editLine(': 雨中，雨声更近了。')
			return writerReply(r)
		},
	)
})

it('仅冻结范围内已采用的新图能恢复复审，后续导演加动作不改变已接受的文本', () =>
	replayScenario(
		async (h, project) => {
			await h.call('workflow.applyPreset', { workId, preset: 'full_auto' })
			const image = await upload(h, 'cg-bridge', 'blue')
			const [chapter] = project.store.listChapters(workId)
			const source =
				'scene 庭院\nsource p0001-p0001\n\n@cg cg-bridge\n: 夜雨。 #aaaa'
			const { revision } = await saveSceneScript(project, {
				ref,
				sceneId,
				source,
				expectedRevision: chapter.revision,
			})
			const repair = {
				...productionDemand(workId, chapterId),
				kind: 'repair' as const,
				targetId: chapterId,
			}
			requestTask(project, repair)
			const executions = new ExecutionStore(project)
			executions.start(repair.executionId)
			executions.interrupt(repair.executionId, 'needs_attention')
			project.database
				.prepare('UPDATE work SET resume_required=1 WHERE work_id=?')
				.run(workId)
			const reviewer = project.store.createSession({
				workId,
				anchorKind: 'chapter',
				anchorId: chapterId,
				role: 'reviewer',
				origin: 'pipeline',
				title: '章节审稿',
			})
			const proposal = project.store.createProposal({
				workId,
				sessionId: reviewer.sessionId,
				actionKind: 'redraw_chapter_assets',
				targetKind: 'chapter',
				targetId: chapterId,
				targetRevision: revision,
				summary: { title: '重绘石桥', payload: {} },
			})
			const plan = planDispatch(project, { ...proposal, reason: '重绘石桥' })
			if (!plan) throw new Error('未生成重绘清单')
			freezeLegacy(project, proposal.proposalId, plan)
			const itemId = await recordReviewRecovery(
				project,
				ref,
				reviewer.sessionId,
				revision,
				repair.taskId,
				undefined,
				[proposal.proposalId],
			)
			const item = readItem(project, workId, itemId)
			await upload(h, 'cg-tree', 'green')
			expect(await resumeAppliedReview(project, item)).toBe(false)
			const batchId = proposal.proposalId
			await h.call('session.proposal.resolve', approveBatch(project, batchId))
			await h.idle()
			const batch = await h.call('crew.rework.get', { workId, batchId })
			expect(batch.status, JSON.stringify(batch)).toBe('success')
			expect(await resumeAppliedReview(project, item)).toBe(false)
			await h.call('bibleAssets.adoptCandidate', {
				workId,
				assetId: 'cg-bridge',
				candidateId: batch.targets[0].candidateIds[0],
				targetRevision: image.asset.revision,
			})
			expect(await resumeAppliedReview(project, item)).toBe(true)
			const accepted = appliedReview(project, readItem(project, workId, itemId))
			expect(accepted.revision).toBe(revision)
			const staged = await saveSceneScript(project, {
				ref,
				sceneId,
				source: source.replace('@cg cg-bridge', '@show rin/coat/neutral left'),
				expectedRevision: revision,
			})
			await expect(
				bindAppliedReview(project, ref, accepted),
			).resolves.toMatchObject({ inputRevision: staged.revision })
		},
		(p, _, mode) => ({
			imageEngine: artTransport(p, mode, () => 'draw').imageEngine,
			offlineTurn: assistant,
		}),
	))
