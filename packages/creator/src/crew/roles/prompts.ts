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
	let template = systemPrompt || loadRolePromptTemplate(role)
	// 自动整章返修共用语法和改编纪律，但不用普通会话的改场、同步等工具指令。
	if (role === 'writer') {
		template = template.replace(
			/<!-- writer:standard -->\r?\n([\s\S]*?)<!-- \/writer:standard -->\r?\n/g,
			vars?.writerMode === 'revision' ? '' : '$1',
		)
	}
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
