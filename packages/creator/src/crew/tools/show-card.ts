import {
	arr,
	obj,
	oneOf,
	opt,
	type Static,
	str,
} from '@earendil-works/pi-schema'
import {
	defineCrewTool,
	looksLikeScriptText,
	sanitizeCardText,
	type UiCardField,
} from '../../agent-runtime'
import type { CrewItem } from '../../contract/items'
import {
	chapterDisplayLabel,
	createDisplayTextResolver,
	getAssetCandidate,
	listAssetCandidates,
	workAssetLabel,
} from '../../domain/assets'
import { decisionRefFor, listItems } from '../../domain/items'
import type { DomainProject } from '../../domain/project'
import { WORK_STATUS_LABELS } from './workflow/helpers'

const text = str({ minLength: 1, pattern: '\\S' })
const parameters = obj({
	action: oneOf(['result', 'list', 'reopen']),
	title: opt(text),
	summary: opt(text),
	fields: opt(arr(obj({ label: text, value: text }), { minItems: 1 })),
	itemId: opt(text),
	proposalId: opt(text),
})
type Args = Static<typeof parameters>
type Context = { project: DomainProject; workId: string }
type Details = {
	action: Args['action']
	title: string
	summary: string
	fields: UiCardField[]
}

// 只收面向创作者的文字。跳转、决策和操作均不能由模型在分项中指定。
function readable(raw: string) {
	const value = raw.trim()
	return (
		/\S/u.test(value.replace(/\p{Cf}/gu, '')) &&
		sanitizeCardText(value) === value &&
		!looksLikeScriptText(value) &&
		!/(?:[{}]|\b(?:Bearer\s+|sk[-_]|(?:api[-_ ]?key|token|password)\s*[:=]|(?:proposal|session|item|task|work|execution)Id\b|[\da-f]{8}-[\da-f-]{27,}\b|[\da-f]{24,}\b)|(?:[A-Za-z]:[\\/]|\/(?:home|tmp|Users|var|private)\/)|\b[\w]+_[\w]+\b)/iu.test(
			value,
		)
	)
}
function result(args: Args): Details {
	const { title, summary, fields } = args
	if (
		!title ||
		!summary ||
		!fields?.length ||
		args.itemId ||
		args.proposalId ||
		![title, summary, ...fields.flatMap((f) => [f.label, f.value])].every(
			readable,
		)
	) {
		throw new Error(
			'请用可读的标题、摘要和分项展示成果，不要填写编号、原始参数或操作。',
		)
	}
	return {
		action: 'result',
		title,
		summary,
		fields: fields.map(({ label, value }) => ({ label: label.trim(), value })),
	}
}
function path(item: CrewItem) {
	switch (item.ownerRoute.view) {
		case 'queue':
			return '请在制作队列核对。'
		case 'editor':
			return '请在剧本页查看。'
		case 'assets':
			return '请从制作台查看素材问题。'
		default:
			return '请在制作台查看。'
	}
}
function lookup({ project, workId }: Context, args: Args) {
	const work = project.store.getWork(workId)
	if (!work) throw new Error('未找到当前作品。')
	const resolve = createDisplayTextResolver(project, workId)
	const options: string[] = []
	const fields: UiCardField[] = []
	// 与「需要你」同源。按当前待办及其当前提案匹配，旧卡不能跟随同组下一次决定。
	for (const item of listItems(project, { workId, status: 'open' }).items) {
		if (!item.actions.length || item.supersededBy) continue
		const { itemId, proposalId, target, failedAttemptId, groupId } = item
		if (
			(args.itemId && args.itemId !== itemId) ||
			(args.proposalId && args.proposalId !== proposalId)
		)
			continue
		if (args.itemId && proposalId && !args.proposalId) continue
		const proposal = proposalId
			? project.store.getProposal(proposalId)
			: undefined
		if (
			proposalId &&
			(proposal?.status !== 'pending' || proposal.workId !== workId)
		)
			continue
		if (
			!proposal &&
			(item.sourceKind === 'gate' || item.sourceKind === 'proposal')
		)
			continue
		const sessionId =
			proposal?.sessionId ?? item.sessionId ?? item.ownerRoute.sessionId
		const session = sessionId && project.store.getSession(sessionId)
		const jump =
			session && session.workId === workId
				? {
						itemId,
						proposalId,
						sessionId: session.sessionId,
						role: session.role,
						failedAttemptId,
						groupId,
						targetId: target.id,
						revision: target.revision,
					}
				: undefined
		const reason = resolve(item.reason)
		const picture =
			item.sourceKind === 'asset_failure' &&
			workAssetLabel(project, workId, target.id)
		const label = [
			item.chapterId && chapterDisplayLabel(project, workId, item.chapterId),
			picture && !reason.includes(picture) && picture,
			readable(reason) ? reason : '待处理事项',
		]
			.filter(Boolean)
			.join(' · ')
		const impact = resolve(item.impact)
		const value = jump
			? readable(impact)
				? impact
				: '可查看原卡。'
			: path(item)
		fields.push({
			label,
			value,
			...(args.action === 'reopen' && jump ? { jump } : {}),
		})
		// 创作者说「这张」「第二张」时，得知道卡上摆着哪几张。
		const shown = (
			(proposalId &&
				decisionRefFor(project, workId, proposalId)?.orderedCandidateIds) ||
			[]
		).map((id, i, all) => {
			const said = getAssetCandidate(project, id)?.inspectionSummary
			return `  第 ${i + 1} 张${all.length > 1 && i === all.length - 1 ? '（最新）' : ''}${said ? `，监修意见：${said}` : ''}`
		})
		options.push(
			`${label}：${value} itemId=${itemId}${proposalId ? ` proposalId=${proposalId}` : ''}`,
			...shown,
			...(item.sourceKind === 'interruption' || item.sourceKind === 'request'
				? ['  创作者说继续时，用 workflow_control 的 resume 接上。']
				: []),
			...(picture
				? listAssetCandidates(project, workId, target.id)
						.filter((c) => c.state === 'pending')
						.map(
							(c) =>
								`  有一张画好没验完的图 candidateId=${c.candidateId}：创作者看过认可就用 assets_adopt 换上；要监修再验就 resume。`,
						)
				: []),
		)
	}
	const status = `查询时的制作状态：${WORK_STATUS_LABELS[work.status]}。`
	const selected = Boolean(args.itemId || args.proposalId)
	const title = fields.length
		? '待处理事项'
		: selected
			? '该事项已失效或不存在'
			: '暂无待处理事项'
	const summary =
		status +
		(fields.length
			? ''
			: work.status === 'paused' || work.status === 'queued'
				? '可在制作队列核对进度。'
				: '可在制作台查看制作进度和历史会话。')
	return { details: { action: args.action, title, summary, fields }, options }
}

export function createShowCardTool(ctx: Context) {
	return defineCrewTool<typeof parameters, Details>({
		name: 'crew_show_card',
		label: '展示卡片',
		description:
			'result 仅用于按要求展示重要成果，必填 title、summary、fields（每项 label、value），不创建审批。list 只查当前作品的有效待办、编号和卡上的候选图。reopen 用查询返回的 itemId 和对应的 proposalId 重显原卡入口，模糊时省略编号列出全部候选。不得猜测编号或以重启制作代替重显。',
		parameters,
		executionMode: 'sequential',
		replay: 'never',
		async execute(_id, args, signal) {
			signal?.throwIfAborted()
			if (args.action === 'result') {
				return {
					details: result(args),
					content: [{ type: 'text', text: '已在当前会话展示成果。' }],
				}
			}
			const { details, options } = lookup(ctx, args)
			// 精确标识仅供模型下一步选取；卡片文案不回显工具正文。
			return {
				details,
				content: [
					{
						type: 'text',
						text: [details.title, details.summary, ...options].join('\n'),
					},
				],
			}
		},
		present(_args, reply, { status }) {
			if (status === 'running')
				return { kind: 'tool_progress', status, title: '整理卡片', summary: '' }
			if (status === 'error' || !reply?.details)
				return {
					kind: 'error',
					status: 'error',
					title: '无法展示卡片',
					summary: '请核对展示内容和待办状态。',
				}
			const { action, title, summary, fields } = reply.details
			return {
				kind: action === 'list' ? 'tool_result' : 'member_card',
				status: 'success',
				title,
				summary,
				fields,
			}
		},
	})
}
