import { msg, scoped } from '../i18n'
import { display } from './display'

// 内置步骤名是给流程设置看的，成员正在做的事换成一句短话；自定义步骤按原名展示。
const presetActions: Record<string, string> = {
	卷大纲与资料整理: msg('读原文'),
	首章视觉与画风定调: msg('定画风'),
	第一章试玩验收: msg('等你试玩'),
	编剧: msg('写剧本'),
	忠实度自动审校: msg('对照原文'),
	舞台分镜调度: msg('排分镜'),
	出图: msg('画图'),
	美术视觉验收: msg('检查画面'),
	发布本章: msg('发布本章'),
	章末复核: msg('章末复核'),
	绘制素材: msg('画图'),
	检查画面: msg('检查画面'),
}
const translateAction = scoped('format')

export function actionLabel(action?: string) {
	const text = display(action)
	const known = presetActions[text.replace(/^.*(章起|章节)自动/, '')]
	return known ? translateAction(known) : text
}
