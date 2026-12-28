import type {
	CommandError,
	ConfigErrorReason,
	CrewItem,
	ImportErrorCode,
	IssueKind,
	PreflightProblemKind,
	ProjectErrorCode,
	ShareErrorCode,
	UnreadableProjectReason,
} from '@novelive/creator/contract'
import {
	commandError,
	parseInvalidConfigMessage,
	stateErrorCodes,
} from '@novelive/creator/contract'
import { msg, scoped } from '../i18n'

const t = scoped('format')

/**
 * 后端错误（kind / code / Error）→ 创作者能看懂的一句话。
 * message 是给用户看的本地化句子；hint 是可选的恢复建议；
 * detail 是原始技术细节，只放进折叠的「详细信息」里。
 * 查不到的输入一律退回通用句子，绝不把英文原文或枚举值当正文。
 */

export interface HumanizedError {
	message: string
	hint?: string
	detail?: string
}

export function placeholderIssue(
	item: Pick<CrewItem, 'issueKind' | 'invalidImage' | 'reason'>,
): HumanizedError | undefined {
	if (item.issueKind !== 'placeholder') return
	return {
		message: item.invalidImage
			? t('图片服务未接受这张图，请检查图像内容和格式。')
			: humanizeError(item.issueKind).message,
		hint: t('已使用占位，仍可继续游玩。'),
		detail: item.reason,
	}
}

const modelIdleDiagnostics = new Set([
	msg('连续5分钟未收到首个有效输出，已中止本次请求。'),
	msg('连续5分钟未收到新的思考进展，已中止本次请求。'),
	msg('连续5分钟未收到新的正文，已中止本次请求。'),
	msg('连续5分钟未收到新的工具参数，已中止本次请求。'),
])

export function modelIdleMessage(message: string) {
	return modelIdleDiagnostics.has(message) ? t(message) : undefined
}

type AnyCode =
	| IssueKind
	| ProjectErrorCode
	| ImportErrorCode
	| ShareErrorCode
	| CommandError['code']

type Entry = { message: string; hint?: string; countMessage?: string }

// 新增 kind/code 时此处会类型报错，必须补上本地化文案。
const table: Record<AnyCode, Entry> = {
	image_delivery_unknown: {
		message: msg('未收到图片，服务商可能已计费。重画可能重复计费。'),
	},
	model_list_missing: {
		message: msg('这个地址没有返回模型列表，请核对接口地址，或手动添加模型。'),
	},
	// 模型错误（issueKinds）
	network: { message: msg('无法连接模型服务，请检查网络后重试。') },
	rate_limited: { message: msg('模型请求过于频繁，请稍后再试或降低并发数。') },
	service_unavailable: {
		message: msg('模型服务暂时不可用，请等待服务恢复或更换模型。'),
	},
	auth: { message: msg('无法通过模型服务的验证，请检查设置中的密钥。') },
	not_found: {
		message: msg('无法找到所选模型，请在设置中检查模型配置。'),
	},
	moderation: {
		message: msg('模型拒绝了这段内容，无法继续生成。'),
		hint: msg('调整相关文字或画面后重试。'),
	},
	invalid_config: {
		message: msg('模型请求的配置无效，请在设置中检查模型参数。'),
	},
	vision_unsupported: {
		message: msg('该角色所选模型不支持图片输入。'),
		hint: msg('请在模型设置中开启识图或更换支持识图的模型。'),
	},
	reasoning_limit: { message: msg('模型没能给出正文结果，请重试。') },
	timed_out: { message: msg('模型响应超时，请稍后重试。') },
	cancelled: { message: msg('操作已取消。') },
	internal: { message: msg('模型返回了无法理解的回复，请重试。') },
	unknown: { message: msg('无法完成操作，请重试。') },
	// 调度错误（issueKinds）
	budget_paused: {
		message: msg('制作花费达到预算上限，已暂停。'),
		hint: msg('提高预算上限或更换模型后可继续制作。'),
	},
	portrait_framing: {
		message: msg('生成的立绘构图不符合要求，请重试出图。'),
	},
	matting_unavailable: {
		message: msg('无法把立绘处理成透明底。'),
		countMessage: msg('无法把 {{count}} 张立绘处理成透明底。'),
		hint: msg('在设置中检查图像模型后重试。'),
	},
	placeholder: {
		message: msg('无法生成图像，已先用占位图代替。'),
		countMessage: msg('无法生成 {{count}} 张图像，已先用占位图代替。'),
		hint: msg('稍后重试出图即可替换。'),
	},
	image_needs_pick: {
		message: msg('这张素材多次审核未通过，需要人工挑选候选。'),
		hint: msg('在制作状态页挑选一张候选图后继续。'),
	},
	// 工程错误（projectErrorCodes）
	invalid_document: {
		message: msg('无法读取这个工程，内容不完整或已损坏。'),
	},
	unsupported_format: { message: msg('无法打开文件，格式不受支持。') },
	unsupported_reader: {
		message: msg('无法打开，这个文件需要更新版本的 Novelive。'),
		hint: msg('请升级 Novelive 后再试。'),
	},
	unsupported_database: {
		message: msg('无法打开，这个工程的数据需要更新版本的 Novelive。'),
		hint: msg('请升级 Novelive 后再试。'),
	},
	// 重新定位校验失败（library.relocate）
	'not-a-project': {
		message: msg('所选文件夹不是有效的工程。'),
		hint: msg('请选择包含 .novelive 工程文件的文件夹。'),
	},
	'work-not-found': {
		message: msg('所选工程里没有这部作品。'),
		hint: msg('作品可能已并入其他卷，或属于另一个工程。'),
	},
	// 导入错误（importErrorCodes）
	invalid_epub: { message: msg('无法读取这份 EPUB。') },
	epub_encrypted: {
		message: msg('无法导入，这份 EPUB 有加密保护。'),
	},
	epub_limit_exceeded: {
		message: msg('这份 EPUB 太大或太复杂，无法导入。'),
	},
	epub_doctype: { message: msg('这份 EPUB 的格式不受支持，无法导入。') },
	epub_no_text: { message: msg('这份 EPUB 里没有可导入的正文。') },
	illustration_mismatch: {
		message: msg('插图与正文的对应关系不一致，无法导入。'),
	},
	invalid_docx: { message: msg('无法读取这份 DOCX，文件可能已损坏。') },
	missing_document: { message: msg('这份 DOCX 缺少正文，无法导入。') },
	invalid_xml: { message: msg('无法读取这份文件，内容结构不完整。') },
	docx_doctype: { message: msg('这份 DOCX 的格式不受支持，无法导入。') },
	no_extractable_text: { message: msg('这份文件里没有可提取的正文。') },
	invalid_pdf: { message: msg('无法读取这份 PDF，文件可能已损坏。') },
	markdown_encoding: {
		message: msg('无法按所选编码读取这份 Markdown。'),
		hint: msg('换一种编码后重试。'),
	},
	no_body_text: { message: msg('这份文件里没有可导入的正文。') },
	txt_encoding_unknown: {
		message: msg('无法识别这份文本文件的编码，请手动选择。'),
	},
	txt_decoding_failed: {
		message: msg('无法按所选编码读取这份文本文件。'),
		hint: msg('换一种编码后重试。'),
	},
	project_not_empty: {
		message: msg('无法导入，当前工程已有内容。'),
		hint: msg('请在空工程里导入文本文件。'),
	},
	invalid_layout: {
		message: msg('章节划分有问题，无法导入。'),
		hint: msg('请检查分卷与章节的设置。'),
	},
	unsupported_source_format: {
		message: msg('无法导入这种格式的原文文件。'),
	},
	unsupported_reference_format: {
		message: msg('无法使用这种格式的参考图。'),
	},
	reference_limit: { message: msg('无法导入，参考图数量超出上限。') },
	unknown_encoding: { message: msg('无法识别原文的编码。') },
	invalid_illustration_selection: {
		message: msg('无法按所选插图导入，请重新选择。'),
	},
	import_reviewed: {
		message: msg('这部作品的导入核对已经完成，不能重新核对。'),
		hint: msg('重新划分会重写全部章节正文；如需调整请在编辑器中修改。'),
	},
	relayout_volume_added: {
		message: msg('无法按当前的分卷加入已有系列。'),
		hint: msg('请调整分卷设置。'),
	},
	invalid_join_target: {
		message: msg('无法加入，所选文件夹不是有效的工程。'),
	},
	join_series_missing: {
		message: msg('无法加入，所选系列不存在，请重新选择工程。'),
	},
	join_series_invalid: {
		message: msg('无法加入，这个工程的系列数据已损坏。'),
	},
	join_target_missing: { message: msg('无法加入，找不到所选工程文件夹。') },
	join_no_text: { message: msg('原文里没有正文，无法加入系列。') },
	join_empty_sections: {
		message: msg('无法加入，原文里有缺少正文的卷或章节。'),
	},
	// 作品包导出／导入错误（shareErrorCodes）
	corrupt_package: { message: msg('无法读取这个作品包，文件已损坏。') },
	write_failed: {
		message: msg('无法写入文件，请检查磁盘空间和文件夹权限。'),
	},
	stale_import: { message: msg('作品包或所选范围已变化，请重新检查。') },
	invalid_selection: {
		message: msg('无法继续，所选的作品范围无效，请重新选择。'),
	},
	// 其余命令错误码
	unsupported: { message: msg('无法完成此操作，当前版本不支持。') },
	context_limit: {
		message: msg('无法处理，这一章的内容超出了模型一次能处理的长度。'),
		hint: msg('把这章拆短一些，或在设置中换用能处理更长内容的模型。'),
	},
	stale_revision: {
		message: msg('内容刚在别处更新过，请刷新后重试。'),
	},
	unpublished: {
		message: msg('这部作品还没有可以游玩的章节。'),
		hint: msg('章节制作完成并发布后即可游玩。'),
	},
	// 状态门禁错误（stateErrorCodes）：抛出方的 message 本身就是可操作的
	// 中文指引（humanizeError 优先取它），这里的码映射只是 message 意外
	// 丢失/非中文时的兜底，绝不露枚举值。
	invalid_state: { message: msg('当前状态不支持这个操作，请稍后重试。') },
	visual_style_not_final: {
		message: msg('画风定稿后才能继续这个操作。'),
		hint: msg('请先在视觉工作台定稿画风。'),
	},
	visual_busy: {
		message: msg('视觉工作台正在出图，等这一批画完再操作。'),
	},
	creator_down: { message: msg('无法连接创作端，请重试。') },
	validation: { message: msg('无法完成操作，输入不符合要求。') },
	creator_slow: {
		message: msg('创作端响应异常缓慢。'),
		hint: msg('重新启动创作端通常可以恢复。'),
	},
	// 制作组与模型运行时错误（crewErrorCodes）
	tool_loop_stall: {
		message: msg('角色多次调用工具未取得进展，已自动中止。'),
		hint: msg('请补充更具体的指令后重试，或换用更强模型。'),
	},
	model_stream_idle: {
		message: msg('模型响应长时间空闲，已中止本次请求。'),
		hint: msg('请重试或检查模型服务状态。'),
	},
	model_repetition_stall: {
		message: msg('模型输出陷入重复循环，已自动中止。'),
		hint: msg('请重试或更换模型后继续。'),
	},
	insufficient_balance: {
		message: msg('模型服务余额或额度不足，无法继续执行。'),
		hint: msg('请充值或前往设置更换模型。'),
	},
	role_boundary: {
		message: msg('当前角色无权执行此操作或访问该范围。'),
	},
	proposal_conflict: {
		message: msg('该提案已被处理或目标内容已更新，无法继续。'),
		hint: msg('请刷新当前会话状态后重试。'),
	},
	attachment_invalid: {
		message: msg('附件无效或路径不合法，无法读取。'),
		hint: msg('请重新选择有效的图片文件。'),
	},
}

// 命令错误（`{ code, message }` 形状）里与模型错误同码但含义不同的条目：
// 此时的 `internal` 不是模型返回了怪回复，`not_found` 也不是模型不存在，
// 不能用模型口吻的文案误导创作者。
const commandOverrides: Partial<Record<AnyCode, Entry>> = {
	internal: { message: msg('无法完成操作，请重试。') },
	not_found: { message: msg('找不到相关内容，请刷新后重试。') },
}

// 结构化 invalid_config / vision_unsupported（CFG-5）：后端抛出的是机器串
// `invalid_config:problem=<problem>:role=<role|->:slot=<slot|->`（key=value
// 定段编码，位置不携带含义），这里按 problem+role 拼出指明角色的本地化文案；
// role/slot 缺失时退回通用句。角色名键与预检横幅一致。
const invalidConfigRoleNames: Record<string, string> = {
	producer: msg('制片'),
	archivist: msg('资料员'),
	writer: msg('编剧'),
	reviewer: msg('审稿'),
	director: msg('导演'),
	painter: msg('画师'),
	painterVariant: msg('画师（差分快速模型）'),
	art_supervisor: msg('美术监修'),
	image: msg('图片模型'),
	// 聊天管线的连接角色：预检表里的 chat-* 标识。
	'chat-main': msg('Agent 主模型'),
	'chat-fast': msg('Agent 快速模型'),
	'chat-archivist': msg('Agent 资料员'),
	'chat-director': msg('Agent 导演'),
	'chat-reviewer': msg('Agent 审稿'),
}

const invalidConfigProblemCopy: Record<PreflightProblemKind, string> = {
	missing_model: msg('没有填写模型名称'),
	missing_key: msg('没有填写 API 密钥'),
	missing_url: msg('接口地址无效'),
	missing_context: msg('缺少上下文长度'),
	vision_required: msg('所选模型不支持图片输入'),
}

/**
 * 机器串 → 指明角色的本地化错误。返回 undefined 表示不是机器串，
 * 调用方继续走通用码映射。文案一律给出「去设置修复」的恢复方向；
 * 深链（/settings/models?tab=roles）由渲染横幅的组件挂上。
 */
function structuredInvalidConfig(
	code: string,
	message: string,
): HumanizedError | undefined {
	if (code !== 'invalid_config' && code !== 'vision_unsupported')
		return undefined
	const parsed = parseInvalidConfigMessage(message)
	if (!parsed) return undefined
	const roleName =
		(parsed.role && invalidConfigRoleNames[parsed.role]) || undefined
	const problem = t(invalidConfigProblemCopy[parsed.problem])
	const text = roleName
		? t(msg('「{{role}}」角色的模型配置不完整：{{problem}}。'), {
				role: t(roleName),
				problem,
			})
		: t(msg('模型配置不完整：{{problem}}。'), { problem })
	return {
		message: text,
		hint: t(msg('请到「设置 → 模型角色」中修复后重试。')),
	}
}

const fallback: Entry = { message: msg('无法完成操作，请重试。') }

const prefixedCode = /^\[([a-z_]+)\]\s*(.*)$/i

function entryFor(code: string): Entry | undefined {
	return (table as Record<string, Entry | undefined>)[code]
}

function commandEntryFor(code: string): Entry | undefined {
	return (
		(commandOverrides as Record<string, Entry | undefined>)[code] ??
		entryFor(code)
	)
}

function render(entry: Entry, detail?: string, count?: number): HumanizedError {
	const hint = entry.hint ? t(entry.hint) : undefined
	const trimmed = detail?.trim()
	const countKey =
		count !== undefined && count >= 1 ? entry.countMessage : undefined
	return {
		message: countKey ? t(countKey, { count }) : t(entry.message),
		...(hint ? { hint } : {}),
		...(trimmed ? { detail: trimmed } : {}),
	}
}

/**
 * 错误对象里已本地化的 message：显式带 `localized` 标记（表单校验）
 * 或本身就是中文（后端按场景写好的文案）。它比任何码映射都具体，
 * 可以直接作为正文展示；英文原文等技术细节不属于这里，只能进 detail。
 */
export function localizedMessage(input: unknown): string | undefined {
	if (!input || typeof input !== 'object') return undefined
	const record = input as { message?: unknown }
	if (typeof record.message !== 'string' || record.message.trim() === '')
		return undefined
	return 'localized' in record || /[㐀-鿿]/.test(record.message)
		? record.message.trim()
		: undefined
}

/**
 * 统一入口：接受 issue kind、错误码字符串、`{ kind, detail }`、
 * `{ code, message }`（命令错误／作品包错误／导入失败）或 Error。
 * `{ code }` 形状按命令错误解读（`internal`/`not_found` 用非模型口吻）；
 * 其余形状按模型／流水线错误解读。Error 会尝试解析遗留的 `[code] …` 前缀；
 * 都不认识时退回通用文案，原始文本只进 detail。
 */
export function humanizeError(input: unknown): HumanizedError {
	if (typeof input === 'string') {
		const entry = entryFor(input)
		return entry ? render(entry) : render(fallback, input)
	}
	if (input && typeof input === 'object') {
		const record = input as {
			kind?: unknown
			code?: unknown
			detail?: unknown
			message?: unknown
			count?: unknown
		}
		const detail =
			typeof record.detail === 'string'
				? record.detail
				: typeof record.message === 'string'
					? record.message
					: undefined
		const count =
			typeof record.count === 'number' && Number.isFinite(record.count)
				? record.count
				: undefined
		if (
			(record.kind === 'model_stream_idle' ||
				record.code === 'model_stream_idle') &&
			detail
		) {
			const message = modelIdleMessage(detail)
			if (message) return { message }
		}
		if (typeof record.kind === 'string') {
			// 制作章节 issue 的形状是 {kind, detail}，detail 就是抛出时的
			// message——结构化 invalid_config 的机器串同样藏在这里。
			if (typeof record.detail === 'string') {
				const structured = structuredInvalidConfig(record.kind, record.detail)
				if (structured) return structured
			}
			const entry = entryFor(record.kind)
			if (entry) return render(entry, detail, count)
		}
		if (typeof record.code === 'string') {
			if ('refusal' in input && commandError.check(input) && input.refusal) {
				const { kind, words } = input.refusal
				const message =
					kind === 'model'
						? t('模型服务找不到所选模型（HTTP 400）。')
						: kind === 'parameter'
							? t('所选模型不支持这次请求的参数（HTTP 400）。')
							: t('模型服务拒绝了请求（HTTP 400）。')
				return {
					message: words
						? `${message} ${t('服务返回：{{words}}', { words })}`
						: message,
					hint:
						kind === 'parameter'
							? t('请检查模型选项，或换用支持该参数的模型。')
							: t('请在模型设置中核对模型 ID 和接口地址，或换一个模型。'),
				}
			}
			// 结构化 invalid_config/vision_unsupported 的机器串优先于通用码映射：
			// 它指明角色与具体问题，是创作者能直接行动的文案。机器串本身
			// 是英文枚举拼接，不再落入 detail（detail 只放真正的技术细节）。
			if (typeof record.message === 'string') {
				const structured = structuredInvalidConfig(record.code, record.message)
				if (structured) return structured
			}
			// 状态门禁错误（stateErrorCodes）的 message 是抛出方写好的可操作
			// 中文指引（styleLibrary.confirm 的「先在样本区挑出要保留的样本…」、工作台
			// 门禁的「画风定稿后才能…」）——它比码映射的通用句具体，优先取；
			// 通用句只兜 message 意外丢失/非中文的情形。
			if (
				(stateErrorCodes as readonly string[]).includes(record.code) &&
				typeof record.message === 'string' &&
				/[㐀-鿿]/.test(record.message)
			)
				return render({ message: msg(record.message) }, undefined, count)
			// invalid_config 的中文本地化 message（表单校验、后端按场景写好的
			// 病因句）同样比通用「配置无效」句具体：非机器串直接透出来当正文；
			// 英文或机器前缀串仍落回结构化解析／通用码映射。
			if (
				record.code === 'invalid_config' &&
				typeof record.message === 'string' &&
				record.message.trim() !== '' &&
				/[㐀-鿿]/.test(record.message) &&
				!/^(invalid_config|vision_unsupported):/.test(record.message)
			)
				return render({ message: msg(record.message) }, undefined, count)
			const entry = commandEntryFor(record.code)
			if (entry) return render(entry, detail, count)
		}
		if (input instanceof Error) {
			const match = prefixedCode.exec(input.message)
			if (match) {
				const entry = entryFor(match[1].toLowerCase())
				if (entry) return render(entry, match[2] || undefined)
			}
		}
		return render(fallback, detail)
	}
	return render(fallback)
}

/**
 * 把 message 与可选的恢复 hint 合成一句完整提示，
 * 供只能显示纯文本的场景（Tooltip、行内小字）使用。
 */
export function formatErrorText(error: HumanizedError): string {
	return error.hint ? `${error.message} ${error.hint}` : error.message
}

// 配置文件损坏原因（contract 枚举）→ 本地化病因句。
// 后端只传机器码，文案全部在这里。
const configReasonCopy: Record<ConfigErrorReason, string> = {
	unreadable: msg('无法读取配置文件。'),
	invalid_json: msg('配置文件不是有效的 JSON。'),
	invalid_fields: msg('配置字段无效。'),
	decrypt_failed: msg('无法解密保存的 API Key，请在设置中重新填写。'),
}

/** 设置页配置错误横幅的病因句；不认识的码退回通用句，绝不露枚举值。 */
export function formatConfigErrorReason(reason: ConfigErrorReason): string {
	return t(
		(configReasonCopy as Record<string, string | undefined>)[reason] ??
			fallback.message,
	)
}

// 用量统计里读不了的工程原因（contract 枚举）→ 本地化短语：
// 横幅里接在「N 部作品无法读取 · 」后面，所以用病因短语而非完整句。
const unreadableReasonCopy: Record<UnreadableProjectReason, string> = {
	moved: msg('项目已移动或删除'),
	unreadable: msg('项目无法读取'),
}

/** 用量页不可读工程的原因短语；不认识的码退回通用句。 */
export function formatUnreadableProjectReason(
	reason: UnreadableProjectReason,
): string {
	return t(
		(unreadableReasonCopy as Record<string, string | undefined>)[reason] ??
			fallback.message,
	)
}
