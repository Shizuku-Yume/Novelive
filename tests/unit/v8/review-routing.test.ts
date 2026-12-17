import { expect, it } from 'vitest'
import {
	readChapterScripts,
	saveSceneScript,
} from '../../../packages/creator/src/domain/script'
import { kernelSse, kernelSseTurn, textSse } from '../../fixtures/kernel-sse'
import { chapterId, volumeId, workId } from '../../fixtures/v8-k6'
import {
	recorded,
	writerReply,
	type Recording,
} from '../../fixtures/writer-runtime'

const ref = { workId, volumeId, chapterId }
const stageIssue = '夜景舞台缺少背景与站位'
const stageGuidance = '请导演补夜景背景并重排站位。'
const textFixGuidance = '在雨声旁补一句雨下得更密了。'
const waitReason =
	'审校只提出了舞台或素材等下游问题，已提交下游确认提案；本轮不交编剧改稿，请确认提案并在下游修改后继续复审。'

const isReview = (r: Recording) =>
	Boolean(r.body.tools?.some((t) => t.function.name === 'review_submit'))
const isWriterTurn = (r: Recording) =>
	JSON.stringify(r.body.messages[0]).includes('Writer）')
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

it('纯舞台：review_submit revise + 下游提案不交编剧，停机待确认，改舞台后继续复审', () => {
	let decisions = 0
	return recorded(
		async ({ call, project, configure, start, requests }) => {
			await configure({ review: true })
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

			// 下游改了舞台（舞台指令变 → 指纹与 revision 变）后继续，才重新审校。
			const chapter = project.store.getChapter(workId, chapterId)
			if (!chapter) throw new Error('缺少章节')
			const { scenes } = await readChapterScripts(project, ref)
			await saveSceneScript(project, {
				ref,
				sceneId: scenes[0].sceneId,
				source: scenes[0].source.replace(
					': 雨中，雨声。 #aaaa',
					'@wait 0.5\n: 雨中，雨声。 #aaaa',
				),
				expectedRevision: chapter.revision,
			})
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
			return writerReply(r)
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
					!r.body.tools &&
					JSON.stringify(r.body.messages).includes(textFixGuidance),
			)
			if (!revised) throw new Error('编剧没有收到退回单的修改要求')
			const task = JSON.stringify(revised.body.messages)
			expect(task).toContain(textFixGuidance)
			expect(task).not.toContain(stageIssue)
			expect(task).not.toContain(stageGuidance)
			expect(decisions).toBe(2)

			const proposal = project.store
				.listProposals(workId)
				.find((p) => p.actionKind === 'restage_chapter')
			const chapter = project.store.getChapter(workId, chapterId)
			expect(proposal?.status).toBe('pending')
			expect(proposal?.targetRevision).toBe(chapter?.revision)
			if (!proposal || !chapter) throw new Error('缺少本次待确认的返工')

			// 实际批准也读 rework_target/frozenTargets 的 frozen inputRef；
			// 不能只把 proposal 卡上的 revision 改齐，执行时却仍旧失效。
			const pending = project.database
				.prepare(
					'SELECT item_id, result_revision FROM proposal WHERE proposal_id = ?',
				)
				.get(proposal.proposalId)
			if (!pending) throw new Error('找不到提案的决策版本')
			const target = {
				kind: 'chapter',
				id: chapter.chapterId,
				revision: Number(pending.result_revision),
			}
			const resolution = await call('session.proposal.resolve', {
				decisionId: crypto.randomUUID(),
				workId,
				proposalId: proposal.proposalId,
				itemId: String(pending.item_id),
				decision: 'approve',
				expectedRevision: target.revision,
				target,
				selection: { batchId: proposal.proposalId, choice: 'execute' },
			})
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
								summary: '文本和舞台都需调整。',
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
				return kernelSse('review_submit', {
					chapterId,
					verdict: 'pass',
					summary: '已与原文核对。',
					issues: [],
				})
			}
			if (
				!r.body.tools &&
				JSON.stringify(r.body.messages).includes(textFixGuidance)
			)
				return textSse(
					'scene 雨夜\nsource p0001-p0001\n\n: 雨中，雨声更近了。 #aaaa',
				)
			return writerReply(r)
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
					!r.body.tools &&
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
			if (
				!r.body.tools &&
				JSON.stringify(r.body.messages).includes(textFixGuidance)
			)
				return textSse(
					'scene 雨夜\nsource p0001-p0001\n\n: 雨中，雨声更近了。 #aaaa',
				)
			return writerReply(r)
		},
	)
})
