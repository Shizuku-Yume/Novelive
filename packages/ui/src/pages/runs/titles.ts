import type { CommandOutput } from '@novelive/creator/contract'
import { formatChapterLabelFor } from '../../format/chapter'
import { scoped } from '../../i18n'
import { chapterText } from '../bible/bibleHelpers'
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

function ordinalSuffix(subject: Subject, inspector?: boolean): string {
	if (!subject.ordinal) return ''
	// 详情头里的单个条目不需要批次序号；列表行仍保留 ` · 第 N 项`。
	if (inspector && subject.ordinal === 1) return ''
	return t(' · 第 {{ordinal}} 项', { ordinal: subject.ordinal })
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

/**
 * 条目标题：视觉素材用候选号/内容名为主体，绝无 id。
 * `step` 给出条目所在步骤 id 时剥掉冗余的操作前缀——步骤行已经
 * 说过「章节预读 / 整理设定卡」，子条目只留内容名（章节、人名、文件名）。
 * `inspector` 模式下再剥掉 ` · 第 1 项`：单个条目在详情头不需要批次序号。
 * 章节标签统一走 chapterText（`第 N 章`，与设定集芯片同一套事实）。
 */
export function itemTitle(
	item: { operation: string; subject: Subject },
	chapterOrder?: ReadonlyMap<string, number>,
	step?: string,
	options?: { inspector?: boolean },
): string {
	const { operation, subject } = item
	const names = subject.names.filter(Boolean).join(' · ')
	const opText = operationLabel(operation)
	// 步骤内的子条目不再重复操作名；步骤外的调用（详情兜底等）保留。
	const op = step === undefined ? opText : ''
	const ordinal = ordinalSuffix(subject, options?.inspector)
	const chapter = chapterText(subject.chapterId ?? undefined, chapterOrder)
	const prefixed = (label: string) =>
		op ? t('{{operation}} · {{names}}', { operation: op, names: label }) : label

	if (subject.assetId && operation.startsWith('art.'))
		return visualItemTitle(subject)
	if (operation === 'import.illustration-crops') {
		// 插图人物裁切：文件名（sourcePath 的 basename）是作品内容而非内部 id。
		const file = subject.sourcePath?.split('/').pop() ?? ''
		const label = names || file
		return label ? prefixed(label) : opText + ordinal
	}
	if (operation === 'import.screening') {
		// 原书插图没有内容名：用归档里的文件名区分，它是作品内容而非内部 id。
		const file = subject.sourcePath?.split('/').pop() ?? ''
		const label = names || file
		return label ? prefixed(label) : opText + ordinal
	}
	if (operation.startsWith('preview.'))
		return (chapter ? prefixed(chapter) : opText) + ordinal
	if (operation.startsWith('synthesis.'))
		return names ? prefixed(names) : opText + ordinal
	if (subject.chapterId && !names) return chapter ? prefixed(chapter) : opText
	return names ? prefixed(names) : opText + ordinal
}

/** 场景序数：从 scene id 里解析数字段；解析不了就舍弃这一段。 */
export function sceneOrdinalLabel(sceneId: string): string {
	const match = /(\d+)(?:\D*)$/.exec(sceneId)
	return match ? t('场景 {{index}}', { index: Number(match[1]) }) : ''
}
