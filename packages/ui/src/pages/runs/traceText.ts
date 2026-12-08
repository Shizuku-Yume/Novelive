import { i18n, msg, scoped } from '../../i18n'

const t = scoped('runs')

/**
 * 运行记录页的本地化展示层：journal 里的阶段字面量、步骤 id、操作
 * （prompt id）、工具名、事件种类全部在这里换成创作者可读的中文，
 * 未登记的内部名一律退回通用标签，绝不以原文泄漏。ui-trace-stages
 * 测试对照 packages/creator 源码里的真实字面量守护覆盖全集。
 */

/** 阶段展示名：键必须覆盖 run journal `stage` 列出现的每一个字面量。 */
export const stageName: Record<string, string> = {
	preview: msg('全书预览'),
	synthesis: msg('综合'),
	'import-screening': msg('插图筛选'),
	'import-illustration-crops': msg('插图人物裁切'),
	write: msg('写剧本'),
	review: msg('审稿'),
	stage: msg('演出'),
	draw: msg('出图'),
	chat: msg('对话'),
	pick: msg('候选挑选'),
	'style-library-classify': msg('画风分类'),
	'style-library-describe': msg('画风描述'),
	'style-library-compose-trial': msg('试画'),
	'style-library-fill-design': msg('生成画风样本'),
	'style-library-sample-review': msg('画风样本审核'),
}

export const stageLabel = (stage: string): string =>
	stage in stageName ? t(stageName[stage]) : t('其他阶段')

/** 工作流步骤（合同 stepId）的展示名。 */
export const stepName: Record<string, string> = {
	preview: msg('章节预读'),
	synthesis: msg('整理设定集'),
	screening: msg('插图筛选'),
	candidates: msg('主视觉候选'),
	write: msg('写剧本'),
	review: msg('审稿'),
	stage: msg('演出'),
	draw: msg('出图'),
	agent: msg('Agent'),
	subagent: msg('子任务'),
}

export const stepLabel = (step: string): string =>
	step in stepName ? t(stepName[step]) : t('其他步骤')

/**
 * 操作名（journal 的 prompt id）的展示名：创作端写运行记录的每个
 * 提示词都在这里有一句创作者可读的名称；未登记退回通用标签。
 */
export const operationName: Record<string, string> = {
	'preview.chapter': msg('章节预读'),
	'preview.digest': msg('预读整理'),
	'synthesis.entity-card': msg('整理设定卡'),
	'synthesis.disambiguate': msg('设定消歧'),
	'synthesis.importance': msg('设定分级'),
	'synthesis.arcs': msg('剧情线整理'),
	'import.screening': msg('插图筛选'),
	'import.illustration-crops': msg('插图人物裁切'),
	'art.painter': msg('画面提示词'),
	'art.review-visual': msg('审核画面'),
	'art.review-style-advisory': msg('画风检查'),
	'art.director': msg('画面构思'),
	'art.director-non-explicit': msg('画面构思'),
	'art.non-graphic': msg('画面构思'),
	'writing.chapter-plan': msg('章节规划'),
	'writing.scene-write': msg('写剧本'),
	'writing.review-fidelity': msg('审稿'),
	'writing.review-style': msg('审稿'),
	'writing.verify-fixes': msg('审稿'),
	'writing.revise-scene': msg('改写剧本'),
	'writing.nvs-examples': msg('演出'),
	'writing.nvs-reference': msg('演出'),
	'chat.main': msg('Agent 对话'),
	'chat.investigator': msg('调查子任务'),
	'chat.bible-auditor': msg('设定审计'),
	'chat.continuity-checker': msg('连贯性检查'),
	'chat.compaction': msg('整理上下文'),
	'organizer.session-title': msg('整理会话标题'),
	'organizer.rules-from-edits': msg('总结写作规则'),
	'ledger.update': msg('更新账目'),
	'style.classify': msg('画风分类'),
	'style.describe': msg('写画风描述'),
	'style.sample': msg('生成画风样本'),
	'style.trial': msg('试画'),
	'style.compose-trial': msg('试画'),
	'style.fill-design': msg('生成画风样本'),
	'style.review-convert': msg('画风样本审核'),
	'style.review-scene': msg('画风样本审核'),
}

export const operationLabel = (operation: string): string =>
	operation in operationName ? t(operationName[operation]) : t('其他操作')

/**
 * 工具名的创作者展示名：finish 工具（submit_*）是各阶段的提交动作，
 * 只读调查工具按动词本地化；未登记的内部工具名退化为通用「调用工具」，
 * 绝不把 snake_case 内部名直接摆进时间线。
 */
export const knownToolName: Record<string, string> = {
	search_source: msg('搜索原文'),
	read_source: msg('阅读原文'),
	read_preview: msg('读章节预览'),
	lookup_bible: msg('查设定集'),
	search_bible: msg('搜索设定集'),
	read_bible_entry: msg('读设定条目'),
	find_term: msg('查术语'),
	check_nvs: msg('检查剧本'),
	search_assets: msg('搜索素材'),
	list_assets: msg('列出素材'),
	stage_state: msg('查演出状态'),
	list_registry: msg('查素材注册表'),
	budget_status: msg('查预算状态'),
	recall_history: msg('回忆历史'),
	read_script: msg('读剧本'),
	read_rules: msg('读规则'),
	diff_versions: msg('对比版本'),
	get_work_overview: msg('看作品概览'),
	get_production_issues: msg('查生产问题'),
	read_trace: msg('读运行记录'),
	read_chapter_preview: msg('读章节预览'),
	view_asset: msg('查看素材图'),
	spawn_agent: msg('派出子任务'),
	draft_rules: msg('起草规则'),
}

export function toolLabel(name: string): string {
	if (name.startsWith('submit_') || name.startsWith('finish'))
		return t('提交结果')
	const key = knownToolName[name]
	return key ? t(key) : t('调用工具')
}

/**
 * 事件载荷是未经校验的 JSON：这里只收窄到「可按键读取」，
 * 具体字段在取用前各自做 typeof/Array.isArray 检查，不声称形状。
 */
function asObject(value: unknown): Record<string, unknown> | undefined {
	return value !== null && typeof value === 'object' && !Array.isArray(value)
		? (value as Record<string, unknown>)
		: undefined
}

/**
 * Token 计数的紧凑中文记数：一万以上用「万」作单位（保留一位小数，
 * 去掉 .0 尾巴），以内退回本地化分组数字。表格与进度条统一走这里，
 * 配合 font-variant-numeric: tabular-nums 对齐。
 */
export function formatTokens(value: number): string {
	if (!Number.isFinite(value)) return '0'
	if (value >= 10000) {
		const wan = value / 10000
		const text =
			wan >= 100
				? Math.round(wan).toString()
				: wan.toFixed(1).replace(/\.0$/, '')
		return t('{{count}} 万', { count: text })
	}
	return new Intl.NumberFormat(i18n.language).format(value)
}

export function formatTime(at: number): string {
	const date = new Date(at)
	if (Number.isNaN(date.getTime())) return ''
	return new Intl.DateTimeFormat(i18n.language, {
		dateStyle: 'medium',
		timeStyle: 'short',
	}).format(date)
}

const sameDay = (a: Date, b: Date): boolean =>
	a.getFullYear() === b.getFullYear() &&
	a.getMonth() === b.getMonth() &&
	a.getDate() === b.getDate()

const clockText = (date: Date): string =>
	new Intl.DateTimeFormat(i18n.language, {
		hour: '2-digit',
		minute: '2-digit',
	}).format(date)

/** 检查器 meta 行时间：当天给「今天 HH:mm」（省掉年份），跨天退回日期+时间。 */
export function formatMetaTime(at: number): string {
	const date = new Date(at)
	if (Number.isNaN(date.getTime())) return ''
	if (sameDay(date, new Date()))
		return t('今天 {{time}}', { time: clockText(date) })
	return formatTime(at)
}

/** 尝试行时间：当天只给 HH:mm，跨天退回日期+时间。 */
export function formatClock(at: number): string {
	const date = new Date(at)
	if (Number.isNaN(date.getTime())) return ''
	if (sameDay(date, new Date())) return clockText(date)
	return formatTime(at)
}
/** 相对时间：刚发生的运行按分钟/小时/天近似，超出两天退回绝对日期。 */
export function formatRelativeTime(at: number): string {
	const diff = Date.now() - at
	if (diff < 0 || diff > 2 * 86400000) return formatTime(at)
	if (diff < 60000) return t('刚刚')
	if (diff < 3600000)
		return t('{{count}} 分钟前', { count: Math.floor(diff / 60000) })
	if (diff < 86400000)
		return t('{{count}} 小时前', { count: Math.floor(diff / 3600000) })
	return t('{{count}} 天前', { count: Math.floor(diff / 86400000) })
}

/** 运行耗时：秒以下精度无意义，长运行按 分/小时 粗粒度近似。 */
/**
 * 耗时格式化：合同提供 activeMs（模型真正在干活的时间并集，
 * 墙钟 end−start 会跨过应用重启与空闲间隔），所有展示一律走这里。
 */
export function formatDurationMs(ms: number): string {
	if (ms <= 0) return ''
	if (ms < 1000) return t('不到 1 秒')
	if (ms < 60000) return t('{{count}} 秒', { count: Math.round(ms / 1000) })
	if (ms < 3600000)
		return t('{{count}} 分钟', { count: Math.round(ms / 60000) })
	// 分钟四舍五入到 60 时必须进位到小时，否则会渲染出「1 小时 60 分钟」。
	const totalMinutes = Math.round(ms / 60000)
	return t('{{hours}} 小时 {{minutes}} 分钟', {
		hours: Math.floor(totalMinutes / 60),
		minutes: totalMinutes % 60,
	})
}

/** 事件种类标签（事件日志的左列小字）。 */
export const eventKindName: Record<string, string> = {
	request: msg('请求'),
	model_attempt: msg('模型尝试'),
	cache: msg('结果复用'),
	tool_call: msg('工具'),
	tool_result: msg('工具'),
	verify: msg('校验'),
	budget: msg('预算'),
	retry: msg('重试'),
	compact: msg('压缩'),
	error: msg('错误'),
}

export function eventKindLabel(kind: string): string {
	return kind in eventKindName ? t(eventKindName[kind]) : t('记录')
}

/** 事件行的创作者文案：按 kind 取摘要载荷里的数字与名称，不渲染原始 JSON。 */
export function eventText(event: { kind: string; payload: unknown }): string {
	const payload = asObject(event.payload)
	if (!payload) return ''
	switch (event.kind) {
		case 'cache':
			return payload.decision === 'hit'
				? t('复用已有结果')
				: payload.reason === 'reuse_disabled'
					? t('本次未启用复用')
					: t('未找到可复用结果')
		case 'model_attempt': {
			const count = typeof payload.attempt === 'number' ? payload.attempt : 0
			if (payload.status === 'cancelled') return t('已中断')
			if (payload.status !== 'completed') return t('发生错误')
			return typeof payload.firstTokenMs === 'number'
				? t('第 {{count}} 次尝试 · 首次输出 {{output}} 毫秒', {
						count,
						output: formatTokens(payload.firstTokenMs),
					})
				: t('第 {{count}} 次尝试完成', { count })
		}
		case 'request': {
			const input = typeof payload.input === 'number' ? payload.input : 0
			const output = typeof payload.output === 'number' ? payload.output : 0
			const cacheRead =
				typeof payload.cacheRead === 'number' ? payload.cacheRead : 0
			return cacheRead > 0
				? t(
						'第 {{turn}} 轮 · 输入 {{input}} · 输出 {{output}} · 缓存命中 {{cache}}',
						{
							turn: typeof payload.turn === 'number' ? payload.turn : 0,
							input: formatTokens(input),
							output: formatTokens(output),
							cache: formatTokens(cacheRead),
						},
					)
				: t('第 {{turn}} 轮 · 输入 {{input}} · 输出 {{output}}', {
						turn: typeof payload.turn === 'number' ? payload.turn : 0,
						input: formatTokens(input),
						output: formatTokens(output),
					})
		}
		case 'tool_call':
			return typeof payload.tool === 'string' && payload.tool
				? toolLabel(payload.tool)
				: t('调用工具')
		case 'tool_result': {
			const tool =
				typeof payload.tool === 'string' && payload.tool
					? toolLabel(payload.tool)
					: t('调用工具')
			return payload.isError === true
				? t('{{tool}} 返回错误', { tool })
				: t('{{tool}} 完成', { tool })
		}
		case 'verify': {
			const rejected = Array.isArray(payload.rejected)
				? payload.rejected.length
				: 0
			return rejected > 0
				? t('校验退回 {{count}} 项', { count: rejected })
				: t('校验通过')
		}
		case 'budget':
			return t('预算提醒：剩余 {{count}} 轮', {
				count: typeof payload.remaining === 'number' ? payload.remaining : 0,
			})
		case 'retry':
			return t('第 {{count}} 次重试', {
				count: typeof payload.attempt === 'number' ? payload.attempt : 0,
			})
		case 'compact':
			return t('上下文已压缩')
		case 'error':
			return t('发生错误')
		default:
			return ''
	}
}

/** 错误事件载荷里的可读消息（message / error / reason 字符串字段），没有就空串。 */
export function eventErrorMessage(payload: unknown): string {
	const object = asObject(payload)
	for (const key of ['message', 'error', 'reason']) {
		const value = object?.[key]
		if (typeof value === 'string' && value.trim()) return value
	}
	return ''
}

/** 画面审核的检查项：命名维度本地化，未登记的检查名归入「其他检查」。 */
export const auditCheckName: Record<string, string> = {
	identity: msg('角色一致'),
	anchors: msg('特征锚点'),
	description: msg('描述符合'),
	style: msg('画风'),
	artifacts: msg('瑕疵'),
}

export const auditCheckLabel = (check: string): string =>
	check in auditCheckName ? t(auditCheckName[check]) : t('其他检查')

/** 执行/步骤/条目的状态词：与固定状态词一致，进行中之外全部静态。 */
export const flowStatusName: Record<string, string> = {
	running: msg('进行中'),
	done: msg('完成'),
	attention: msg('需要处理'),
	stopped: msg('已中断'),
	waiting: msg('等待'),
}

export const flowStatusLabel = (status: string): string =>
	status in flowStatusName ? t(flowStatusName[status]) : t('完成')

/**
 * 单次尝试（run）的状态词：ok / partial / escalated / interrupted。
 * 与流状态分开——escalated 不是「需要处理」的工作流态，
 * 而是这次模型调用自身被升级出局。
 */
export const runStatusName: Record<string, string> = {
	running: msg('进行中'),
	ok: msg('完成'),
	partial: msg('部分完成'),
	escalated: msg('需要处理'),
	interrupted: msg('已中断'),
}

export const runStatusLabel = (status: string): string =>
	status in runStatusName ? t(runStatusName[status]) : t('完成')
