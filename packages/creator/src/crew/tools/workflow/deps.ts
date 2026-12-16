import { sanitizeCardText } from '../../../agent-runtime'
import { createDisplayTextResolver } from '../../../domain/assets'
import { roleDisplayName } from '../crew-sync'
import { workflowError } from './helpers'
import type { WorkflowToolDeps, WorkflowToolsContext } from './types'

export function createWorkflowToolDeps(
	ctx: WorkflowToolsContext,
): WorkflowToolDeps {
	const resolveDisplayText = createDisplayTextResolver(ctx.project, ctx.workId)
	return {
		resolveDisplayText,
		/** 回声模型侧 content 时的兜底：无中文则视为内部文案，用中文兜底替代。 */
		cardEcho: (text: string | undefined, fallback: string): string =>
			text !== undefined && /[㐀-䶿一-鿿豈-﫿]/u.test(text)
				? resolveDisplayText(sanitizeCardText(text))
				: fallback,
		producerGuard: <T>(details: T) => {
			if (ctx.role === 'producer') {
				return null
			}
			return workflowError(
				`权限不足：工作流与作品设置仅限总控制片操作，当前角色为「${roleDisplayName(ctx.role)}」。`,
				details,
			)
		},
	}
}
