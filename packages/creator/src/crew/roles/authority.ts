import type { CrewTool } from '../../agent-runtime'
import type { ManualTurn, TurnAuthority } from '../../domain/sessions'
import { readOnly } from '../tools'

// 这些编辑本身不启动制作。新工具不能因不叫“画图”就自动获得许可。
const editorial = [
	'edit_scene',
	'text_replace',
	'bible_write',
	'bible_resolve_conflict',
	'rules_write',
	'writer_config_write',
	'source_edit_volumes',
	'source_screen_illustrations',
	'workflow_update_work_settings',
]

export function authorityPrompt(scope?: TurnAuthority) {
	switch (scope?.authority) {
		case 'read_only':
			return '\n本轮只读，只能查阅资料和回答问题，不修改、审批或转派。'
		case 'no_images':
			return '\n本轮可以编辑文字，不得出图、审批、启动制作或转派。'
		case 'selected_lines':
			return `\n本轮只能查阅和用 edit_scene 的 replace_lines 修改章节 ${scope.chapterId}、场次 ${scope.sceneId} 的句子 ${scope.lineIds.map((id) => `#${id}`).join('、')}。每句用 newLine 写一行完整的原格式正文，不增删、不改演出、不出图、不转派。`
		default:
			return ''
	}
}

/** 在参数校验之后、进入任何写入及其附带动作之前检查，已交给模型的旧工具也会读到新限制。 */
export function bindTurnAuthority(tool: CrewTool, turn: ManualTurn): CrewTool {
	if (tool.name === 'craft_read' || readOnly.has(tool.name)) return tool
	return {
		...tool,
		async execute(...args) {
			const scope = turn.current
			const params = args[1]
			if (
				!scope ||
				(scope.authority === 'no_images' && editorial.includes(tool.name)) ||
				(scope.authority === 'selected_lines' && tool.name === 'edit_scene') ||
				((tool.name === 'source_screen_illustrations' ||
					tool.name === 'crew_show_card') &&
					typeof params === 'object' &&
					params &&
					'action' in params &&
					params.action === 'list')
			)
				return tool.execute(...args)
			const reason = `本轮未授权此操作。${authorityPrompt(scope).trim()}`
			return {
				isError: true,
				content: [{ type: 'text', text: reason }],
				details: { denied: reason },
			}
		},
		present(params, result, context) {
			const details = result?.details
			if (
				typeof details === 'object' &&
				details &&
				'denied' in details &&
				typeof details.denied === 'string'
			)
				return {
					kind: 'tool_result',
					status: 'error',
					title: '超出本轮委托范围',
					summary: details.denied.split('。')[0],
				}
			return tool.present(params, result, context)
		},
	}
}
