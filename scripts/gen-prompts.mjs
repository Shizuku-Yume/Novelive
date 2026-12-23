// 把职务提示词 crew/roles/prompts/*.md 内嵌进 infra/config/prompts-embedded.ts。
// 改完提示词后运行：node scripts/gen-prompts.mjs
import { execFileSync } from 'node:child_process'
import { readFileSync, writeFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

const path = (rel) =>
	fileURLToPath(new URL('../packages/creator/src/' + rel, import.meta.url))
const roles = [
	'producer',
	'archivist',
	'writer',
	'reviewer',
	'director',
	'painter',
	'art_supervisor',
]
const entries = roles.map((role) => {
	const text = readFileSync(path(`crew/roles/prompts/${role}.md`), 'utf8')
	return `${role}: ${JSON.stringify(text.replace(/\r\n?/g, '\n'))},`
})
const target = path('infra/config/prompts-embedded.ts')
writeFileSync(
	target,
	`// 由 scripts/gen-prompts.mjs 生成，不要手改。
import type { CrewRoleDto as CrewRole } from '../../contract/refs'

export const EMBEDDED_ROLE_PROMPTS: Record<CrewRole, string> = {
${entries.join('\n')}
}
`,
)
execFileSync('pnpm', ['exec', 'biome', 'check', '--write', target], {
	stdio: 'ignore',
	shell: process.platform === 'win32',
})
