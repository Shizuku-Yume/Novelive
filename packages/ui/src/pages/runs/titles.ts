import type { CommandOutput } from '@novelive/creator/contract'
import { formatChapterLabelFor } from '../../format/chapter'
import { scoped } from '../../i18n'
import { operationLabel } from './traceText'

const t = scoped('runs')

type WorkflowSummary =
	CommandOutput<'agentTrace.workflows'>['workflows'][number]
type Subject = WorkflowSummary['subject']

/**
 * 执行与条目的创作者可读标题。合同规则：subject.names 只带内容名
 * （角色/造型/场景名），本地化标签由 UI 用 operation + subject 组合；
 * workflowKey / itemKey / 章节 id 绝不渲染上屏。
 */

/** 执行列表与详情页的标题：准备制作 / 第 N 章 · 第 K 次制作 / Agent 对话 / 重绘 · … */
export function workflowTitle(
	workflow: Pick<WorkflowSummary, 'kind' | 'subject' | 'attempt'>,
	chapters: readonly { chapterId: string; title?: string }[],
): string {
	switch (workflow.kind) {
		case 'preparation':
			return t('准备制作')
		case 'chapter': {
			const label = formatChapterLabelFor(
				chapters,
				workflow.subject.chapterId ?? undefined,
			)
			return t('{{chapter}} · 第 {{attempt}} 次制作', {
				chapter: label,
				attempt: workflow.attempt,
			})
		}
		case 'agent': {
			const name = workflow.subject.names[0]
			return name ? t('Agent 对话 · {{name}}', { name }) : t('Agent 对话')
		}
		case 'redraw': {
			const name = workflow.subject.names.filter(Boolean)[0] ?? ''
			return name ? t('重绘 · {{name}}', { name }) : t('重绘')
		}
	}
}

function ordinalSuffix(subject: Subject): string {
	return subject.ordinal
		? t(' · 第 {{ordinal}} 项', { ordinal: subject.ordinal })
		: ''
}

/**
 * 视觉素材的标题主体：候选 / 主视觉 / 原书插图参考。
 * 合同规则（backend 投影）：候选素材 assetId 形为
 * `<characterId>/<costumeId>/costume-N` 或 `visual-N`，ordinal 即候选号；
 * names[0] 角色名、names[1] 造型描述（太长，只作副行，不进标题）。
 * `costume-epub` 开头的候选是原书插图参考图。
 */
function visualItemTitle(subject: Subject): string {
	const assetId = subject.assetId ?? ''
	const candidate = assetId.split('/').pop() ?? ''
	const isEpub = candidate.startsWith('costume-epub')
	const name = subject.names.filter(Boolean)[0] ?? ''
	if (isEpub)
		return name ? t('{{name}} · 原书插图参考', { name }) : t('原书插图参考')
	const ordinal = subject.ordinal
	if (assetId.endsWith(`visual-${ordinal}`) || candidate.startsWith('visual-'))
		return ordinal
			? t('主视觉 · 候选 {{ordinal}}', { ordinal })
			: t('主视觉候选')
	if (name && ordinal)
		return t('{{name}} · 候选 {{ordinal}}', { name, ordinal })
	if (name) return name
	if (ordinal) return t('第 {{ordinal}} 张候选', { ordinal })
	return operationLabel('art.painter')
}

/** 标题副行：造型描述等长文本，调用方以 muted + ellipsis 渲染。 */
export function itemSubtitle(item: { subject: Subject }): string {
	return item.subject.names.filter(Boolean)[1] ?? ''
}

/** 条目标题：视觉素材用候选号/内容名为主体，其余操作名打头，绝无 id。 */
export function itemTitle(
	item: { operation: string; subject: Subject },
	chapters: readonly { chapterId: string; title?: string }[],
): string {
	const { operation, subject } = item
	const names = subject.names.filter(Boolean).join(' · ')
	if (subject.assetId && operation.startsWith('art.'))
		return visualItemTitle(subject)
	if (operation === 'import.illustration-crops') {
		// 插图人物裁切：文件名（sourcePath 的 basename）是作品内容而非内部 id。
		const file = subject.sourcePath?.split('/').pop() ?? ''
		const label = names || file
		return label
			? t('插图人物裁切 · {{names}}', { names: label })
			: t('插图人物裁切') + ordinalSuffix(subject)
	}
	if (operation === 'import.screening') {
		// 原书插图没有内容名：用归档里的文件名区分，它是作品内容而非内部 id。
		const file = subject.sourcePath?.split('/').pop() ?? ''
		const label = names || file
		return label
			? t('插图筛选 · {{names}}', { names: label })
			: t('插图筛选') + ordinalSuffix(subject)
	}
	if (operation.startsWith('preview.'))
		return subject.chapterId
			? t('{{operation}} · {{chapter}}', {
					operation: operationLabel(operation),
					chapter: formatChapterLabelFor(chapters, subject.chapterId),
				}) + ordinalSuffix(subject)
			: operationLabel(operation) + ordinalSuffix(subject)
	if (operation.startsWith('synthesis.'))
		return names
			? t('{{operation}} · {{names}}', {
					operation: operationLabel(operation),
					names,
				})
			: operationLabel(operation) + ordinalSuffix(subject)
	if (subject.chapterId && !names)
		return t('{{operation}} · {{chapter}}', {
			operation: operationLabel(operation),
			chapter: formatChapterLabelFor(chapters, subject.chapterId),
		})
	return names
		? t('{{operation}} · {{names}}', {
				operation: operationLabel(operation),
				names,
			})
		: operationLabel(operation) + ordinalSuffix(subject)
}

/** 场景序数：从 scene id 里解析数字段；解析不了就舍弃这一段。 */
export function sceneOrdinalLabel(sceneId: string): string {
	const match = /(\d+)(?:\D*)$/.exec(sceneId)
	return match ? t('场景 {{index}}', { index: Number(match[1]) }) : ''
}
