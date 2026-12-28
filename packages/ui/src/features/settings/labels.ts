import type {
	CommandOutput,
	ConfigErrorReason,
} from '@novelive/creator/contract'
import { scoped } from '../../i18n'

const t = scoped('settings')
export function configErrorLabel(reason: ConfigErrorReason) {
	const reasons = {
		invalid_json: t('配置文件格式错误。'),
		invalid_fields: t('配置中有无效字段。'),
		unreadable: t('无法读取配置文件。'),
		decrypt_failed: t('无法解密配置文件。'),
	}
	return reasons[reason]
}
export function presetName(name: string) {
	switch (name) {
		case 'default':
			return t('默认')
		case 'full_auto':
			return t('全自动')
		case 'refined':
			return t('精修')
		case 'custom':
			return t('自定义')
		default:
			return name
	}
}
export function stepName(id: string) {
	const labels: Record<string, string> = {
		outline: t('大纲与资料'),
		first_chapter_visual: t('首章视觉'),
		ch1_playtest: t('首章试玩'),
		chapter_write: t('编写剧本'),
		chapter_review: t('审稿'),
		chapter_direct: t('分镜演出'),
		chapter_paint: t('绘制画面'),
		chapter_inspect: t('美术验收'),
		chapter_publish: t('发布章节'),
	}
	return labels[id] ?? t('自定义检查')
}
export function toolName(name: string) {
	const labels: Record<string, string> = {
		source_read: t('读取原文'),
		source_search: t('检索原文'),
		crew_delegate: t('委派子助手'),
		crew_show_card: t('展示卡片'),
		source_read_notes: t('读取笔记'),
		source_edit_volumes: t('编辑分卷'),
		source_screen_illustrations: t('筛选插图'),
		bible_read: t('读取设定'),
		bible_search: t('检索设定'),
		bible_write: t('编辑设定'),
		bible_resolve_conflict: t('解决设定冲突'),
		script_read_chapter: t('读取章节剧本'),
		script_read_context: t('读取相邻章节'),
		script_search: t('检索剧本'),
		assets_read: t('读取素材'),
		art_direct: t('安排演出'),
		assets_adopt: t('采用候选图'),
		art_paint: t('绘图'),
		art_inspect: t('检查画面'),
		edit_scene: t('编辑场景'),
		text_replace: t('全书替换文字'),
		review_submit: t('提交审稿'),
		review_return_to_writer: t('退回编剧'),
		craft_read: t('查阅创作方法'),
		rules_list: t('读取规则'),
		rules_write: t('编辑规则'),
		crew_sync_report: t('同步进度'),
		crew_propose_downstream: t('发起后续提案'),
		writer_config_read: t('读取编剧配置'),
		writer_config_write: t('编辑编剧配置'),
		workflow_read_plan: t('读取流程'),
		workflow_update_plan: t('编辑流程'),
		workflow_update_work_settings: t('编辑作品设置'),
		workflow_control: t('控制制作'),
		workflow_dispatch: t('分派任务'),
	}
	return labels[name] ?? t('职务工具')
}

export function toolDescription(name: string) {
	const descriptions: Record<string, string> = {
		source_read: t('按章节和段落核对原作。'),
		source_search: t('按词句定位原作中的出处。'),
		crew_delegate: t('让同职务的子助手并行查阅资料，只返回结论。'),
		crew_show_card: t('展示重要成果，查找或重显已有待办卡。'),
		source_read_notes: t('查看已整理的原文笔记。'),
		source_edit_volumes: t('调整分卷结构与章节归属。'),
		source_screen_illustrations: t('筛选原作插图并决定取舍。'),
		bible_read: t('查看角色、地点与术语设定。'),
		bible_search: t('按名称或关键词检索设定。'),
		bible_write: t('新增或更新角色与世界设定。'),
		bible_resolve_conflict: t('合并或裁定冲突的设定条目。'),
		script_read_chapter: t('查看当前章已交付的剧本。'),
		script_read_context: t('读取上一章结尾与下一章开头。'),
		script_search: t('在全书剧本里查找台词、角色或素材。'),
		assets_read: t('查看已生成的立绘与场景素材。'),
		art_direct: t('安排分镜、构图与演出调度。'),
		assets_adopt: t('把候选图换成正在使用的图。'),
		art_paint: t('生成立绘、背景与剧情插图。'),
		art_inspect: t('对照设定与画风验收画面。'),
		edit_scene: t('修改单场台词、动作与调度。'),
		text_replace: t('在剧本和设定里统一换掉一个称呼或用词。'),
		review_submit: t('提交本轮审稿意见与结论。'),
		review_return_to_writer: t('将未通过的剧本退回编剧返修。'),
		craft_read: t('按需查阅一种创作方法、示例和自检要点。'),
		rules_list: t('读取当前适用的创作规则。'),
		rules_write: t('提议修改本作规则，确认后生效。'),
		crew_sync_report: t('向制作组同步当前进展摘要。'),
		crew_propose_downstream: t('发起影响后续章节的修改提案。'),
		writer_config_read: t('查看当前编剧预设与约束。'),
		writer_config_write: t('更新编剧预设与文风配置。'),
		workflow_read_plan: t('查看当前制作流程与步骤状态。'),
		workflow_update_plan: t('调整流程步骤与门禁配置。'),
		workflow_update_work_settings: t('修改作品级创作参数。'),
		workflow_control: t('启动、暂停或推进制作流程。'),
		workflow_dispatch: t('向其他制作组职务分派任务。'),
	}
	return descriptions[name]
}

export function writerPresetOptions(
	catalog: CommandOutput<'writer.presets.list'>,
	local: boolean,
) {
	const options = catalog.presets.map((p) => ({ label: p.name, value: p.id }))
	if (local) {
		const current = catalog.presets.find((p) => p.id === catalog.defaultId)
		options.unshift({
			label: current
				? t('跟随全局（{{name}}）', { name: current.name })
				: t('跟随全局'),
			value: '',
		})
	}
	return options
}
