import fs from 'node:fs'
import { CREW_ROLES, type CrewRole } from '../../domain/project'
import { EMBEDDED_ROLE_PROMPTS } from '../../infra/config'

export { EMBEDDED_ROLE_PROMPTS }

const promptTemplateCache = new Map<CrewRole, string>()
const PLACEHOLDER_RE = /\{\{([a-zA-Z0-9_.-]+)\}\}/g

function assertValidCrewRole(role: CrewRole): void {
	if (!CREW_ROLES.includes(role)) {
		throw new Error(`未知制作组角色：${String(role)}`)
	}
}

export function clearRolePromptTemplateCache(): void {
	promptTemplateCache.clear()
}

export function loadRolePromptTemplate(role: CrewRole): string {
	assertValidCrewRole(role)
	const cached = promptTemplateCache.get(role)
	if (cached !== undefined) {
		return cached
	}
	let content: string
	try {
		const fileUrl = new URL(`./prompts/${role}.md`, import.meta.url)
		content = fs.readFileSync(fileUrl, 'utf8')
	} catch {
		content = EMBEDDED_ROLE_PROMPTS[role]
	}
	promptTemplateCache.set(role, content)
	return content
}

export function renderRolePrompt(
	role: CrewRole,
	vars?: Record<string, string | undefined>,
	systemPrompt?: string,
): string {
	const template = systemPrompt || loadRolePromptTemplate(role)
	if (!vars) {
		return template
	}
	return template.replace(PLACEHOLDER_RE, (match, key: string) => {
		if (!Object.hasOwn(vars, key)) {
			return match
		}
		const replacement = vars[key]
		return replacement !== undefined ? replacement : match
	})
}

export function listRolePromptTemplates(): Record<CrewRole, string> {
	const entries = CREW_ROLES.map(
		(role) => [role, loadRolePromptTemplate(role)] as const,
	)
	return Object.fromEntries(entries) as Record<CrewRole, string>
}

/** 设定、剧本、演出和画面都要照同一份改编要求来，只告诉编剧会让画面停在原作里。 */
export function requirementsPrompt(requirements?: string) {
	const text = requirements?.trim()
	if (!text) return ''
	return `\n\n## 创作者对本作的改编要求\n\n${text}\n\n你负责的部分按这份要求来做；它改动了原文的时代、地点、身份或外形时，以它为准，没提到的照原文。整理设定时直接写改编后的样子，后面的画面和剧本都以设定为准。`
}

export function showCardPrompt(tools: readonly { name: string }[]) {
	if (!tools.some((tool) => tool.name === 'crew_show_card')) return ''
	return '\n\n普通说明直接回复。创作者明确要求展示重要成果时，用 crew_show_card 的 result，写标题、摘要和逐项内容，不能伪造审批。询问待办或要求重显审阅时先用 list 查本作现状。要求重显时用 reopen 和查到的 itemId、proposalId 定位原卡；指代不清时不传编号列出可选项，不替用户选择。无可用卡就说明实际状态和查看路径。不要猜测或展示编号、原始参数，不要为重显创建提案、重启制作或重发请求。'
}

export function delegationPrompt(
	role: CrewRole,
	tools: readonly { name: string }[],
) {
	if (!tools.some((tool) => tool.name === 'crew_delegate')) return ''
	const general =
		'\n\n可通过 crew_delegate 一次委派多项彼此独立的查阅，tasks 每项必填 task（含完整目标、范围与定位，子助手看不到这里的历史）和 summary（给创作者看的简短中文概述，不写内部编号）。子助手同职务且只读，按输入顺序返回结论与出处；由你核对、合并并在本轮权限内写入。'
	if (role === 'archivist' && tools.some((tool) => tool.name === 'source_read'))
		return (
			general +
			'\n长卷先用 source_read 取本卷目录，再用 crew_delegate 分章并行核读，全部章节写成一项、用 chapterIds 列出。要求逐页读到正文末尾，提取本章进展、人物、设定和伏笔，标明章节和段落出处。一次最多读 30 章，章数更多时分批：读完一批就把这批的大纲和设定写入，再委派下一批，后面出现的新信息补进已有条目。按目录核对覆盖数，父会话只补缺失或冲突处。不以抽样冒充通读；有遗漏必须注明未核实范围。'
		)
	if (role === 'writer')
		return (
			general +
			'\n备料时原文、设定与上一章结尾已经附好，不要委派重读；只有要核对其他多个章节时才委派。子助手不得落笔。'
		)
	return general
}
