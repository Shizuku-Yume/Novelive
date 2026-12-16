import {
	arr,
	bool,
	int,
	nullable,
	num,
	obj,
	oneOf,
	opt,
	type Static,
	str,
} from '@earendil-works/pi-schema'
import {
	type CrewTool,
	defineCrewTool,
	recordExecutedAction,
	sanitizeCardText,
	type UiCardField,
} from '../../agent-runtime'
import {
	chapterDisplayLabel,
	createDisplayTextResolver,
} from '../../domain/assets'
import {
	CREW_ROLES,
	type CrewRole,
	type DomainProject,
	fieldChanges,
	type RoleRuleRecord,
	type RuleRole,
} from '../../domain/project'
import { roleDisplayName } from './crew-sync'

export type WriterReplacementRule =
	import('../../contract/config-schema').WriterReplacement

export interface WriterSamplingConfig {
	temperature?: number | null
	topP?: number | null
	maxOutputTokens?: number | null
}

export interface WriterConfigSnapshot {
	style: string
	constraints: string
	sampling?: WriterSamplingConfig
	replacements: WriterReplacementRule[]
}

function configFields(config: WriterConfigSnapshot) {
	return {
		文风设定: config.style,
		约束说明: config.constraints,
		温度: String(config.sampling?.temperature ?? '默认'),
		核采样: String(config.sampling?.topP ?? '默认'),
		输出上限: String(config.sampling?.maxOutputTokens ?? '默认'),
		后处理替换规则: config.replacements
			.map(
				(rule, index) =>
					(rule.name || '规则 ' + (index + 1)) +
					(rule.enabled === false ? '（停用）' : '（启用）'),
			)
			.join('\n'),
	}
}

export interface WriterConfigStore {
	read(): Promise<WriterConfigSnapshot> | WriterConfigSnapshot
	update(
		change: (before: WriterConfigSnapshot) => WriterConfigSnapshot,
		options?: {
			signal?: AbortSignal
			/** Runs synchronously when the new config is published. */
			onCommit?: (before: WriterConfigSnapshot) => void
		},
	): Promise<WriterConfigSnapshot> | WriterConfigSnapshot
}

export interface RulesToolsContext {
	project: DomainProject
	workId: string
	role: CrewRole
	sessionId: string
	writerConfigStore?: WriterConfigStore
}

const REGEX_FLAGS_RE = /^[dgimsuvy]*$/
const RULE_ROLES = [...CREW_ROLES, 'all'] as const satisfies readonly RuleRole[]

function ruleRoleLabel(role: RuleRole): string {
	return role === 'all' ? '全体角色' : roleDisplayName(role)
}

export function validateRegexRule(find: string, flags?: string): string | null {
	if (!find || find.length === 0) {
		return '替换规则的匹配模式不能为空。'
	}
	const effectiveFlags = flags ?? 'g'
	if (!REGEX_FLAGS_RE.test(effectiveFlags)) {
		return `正则标志位「${effectiveFlags}」无效，仅允许使用 d、g、i、m、s、u、v、y。`
	}
	try {
		new RegExp(find, effectiveFlags)
		return null
	} catch {
		return `正则表达式「${find}」语法无效，请检查括号、转义或字符类写法。`
	}
}

export { replaceDraft as applyWriterReplacements } from '../writer'

const rulesListSchema = obj({
	role: opt(oneOf(RULE_ROLES)),
	chapterId: opt(str({ minLength: 1 })),
	enabledOnly: opt(bool()),
})

type RulesListArgs = Static<typeof rulesListSchema>

interface RulesListDetails {
	rules: RoleRuleRecord[]
	filterRole?: RuleRole
	chapterId?: string
}

const rulesWriteSchema = obj({
	action: oneOf(['add', 'update', 'toggle', 'remove'] as const),
	targetRole: opt(oneOf(RULE_ROLES)),
	ruleId: opt(str({ minLength: 1 })),
	text: opt(str({ minLength: 1 })),
	scopeChapterId: opt(nullable(str({ minLength: 1 }))),
	enabled: opt(bool()),
})

type RulesWriteArgs = Static<typeof rulesWriteSchema>

interface RulesWriteDetails {
	action: RulesWriteArgs['action']
	ruleId: string
	targetRole: RuleRole
	summaryText: string
	proposalId: string
	enabled?: boolean
}

const writerConfigReadSchema = obj({})

interface WriterConfigReadDetails {
	config: WriterConfigSnapshot
}

const writerReplacementInputSchema = obj({
	scope: opt(oneOf(['body', 'full_script'])),
	name: opt(str()),
	find: str({ minLength: 1 }),
	flags: opt(str()),
	replace: str(),
	enabled: opt(bool()),
})

const writerSamplingInputSchema = obj({
	temperature: opt(nullable(num({ minimum: 0, maximum: 2 }))),
	topP: opt(nullable(num({ minimum: 0, maximum: 1 }))),
	maxOutputTokens: opt(
		nullable(int({ minimum: 1, maximum: Number.MAX_SAFE_INTEGER })),
	),
})

const writerConfigWriteSchema = obj({
	style: opt(str()),
	constraints: opt(str()),
	sampling: opt(writerSamplingInputSchema),
	replacements: opt(arr(writerReplacementInputSchema)),
})

type WriterConfigWriteArgs = Static<typeof writerConfigWriteSchema>

interface WriterConfigWriteDetails {
	config: WriterConfigSnapshot
	proposalId: string
	changedFields: string[]
}

const DEFAULT_WRITER_CONFIG: WriterConfigSnapshot = {
	style: '',
	constraints: '',
	sampling: {},
	replacements: [],
}

function validateSampling(
	sampling: WriterSamplingConfig | undefined,
): string | null {
	if (!sampling) {
		return null
	}
	if (sampling.temperature !== undefined && sampling.temperature !== null) {
		if (
			!Number.isFinite(sampling.temperature) ||
			sampling.temperature < 0 ||
			sampling.temperature > 2
		) {
			return '采样温度必须在 0 到 2 之间。'
		}
	}
	if (sampling.topP !== undefined && sampling.topP !== null) {
		if (
			!Number.isFinite(sampling.topP) ||
			sampling.topP < 0 ||
			sampling.topP > 1
		) {
			return '核采样阈值必须在 0 到 1 之间。'
		}
	}
	if (
		sampling.maxOutputTokens !== undefined &&
		sampling.maxOutputTokens !== null
	) {
		if (
			!Number.isInteger(sampling.maxOutputTokens) ||
			sampling.maxOutputTokens < 1
		) {
			return '最大输出 Token 数（maxOutputTokens）必须为正整数。'
		}
	}
	return null
}

function errorToolResult<T>(message: string, details: T) {
	return {
		content: [{ type: 'text' as const, text: message }],
		details,
		isError: true,
	}
}

export function createRulesTools(ctx: RulesToolsContext): CrewTool[] {
	const resolveDisplayText = createDisplayTextResolver(ctx.project, ctx.workId)
	/** 回声模型侧 content 时的兜底：无中文则视为内部文案，用中文兜底替代。 */
	const cardEcho = (text: string | undefined, fallback: string): string =>
		text !== undefined && /[㐀-䶿一-鿿豈-﫿]/u.test(text)
			? resolveDisplayText(sanitizeCardText(text))
			: fallback

	const rulesList = defineCrewTool<typeof rulesListSchema, RulesListDetails>({
		name: 'rules_list',
		label: '查看角色规则',
		description:
			'读取当前作品生效的角色规则列表，支持按角色、章节与启用状态筛选。',
		parameters: rulesListSchema,
		executionMode: 'parallel',
		replay: 'safe',
		async execute(_toolCallId, params: RulesListArgs) {
			if (
				ctx.role !== 'producer' &&
				params.role !== undefined &&
				params.role !== ctx.role &&
				params.role !== 'all'
			) {
				const msg = `权限不足：${roleDisplayName(ctx.role)}仅可查看自身及全体规则，不能查看「${ruleRoleLabel(params.role)}」的专属规则。`
				return errorToolResult(msg, { rules: [] })
			}

			let rules: RoleRuleRecord[]
			if (ctx.role !== 'producer') {
				const loaded = ctx.project.store.listRoleRules(ctx.workId, {
					role: ctx.role,
					...(params.chapterId ? { chapterId: params.chapterId } : {}),
					...(params.enabledOnly !== undefined
						? { enabledOnly: params.enabledOnly }
						: {}),
				})
				rules =
					params.role === 'all'
						? loaded.filter((rule) => rule.role === 'all')
						: params.role === ctx.role
							? loaded.filter((rule) => rule.role === ctx.role)
							: loaded
			} else if (params.role === 'all') {
				rules = ctx.project.store
					.listRoleRules(ctx.workId, {
						...(params.chapterId ? { chapterId: params.chapterId } : {}),
						...(params.enabledOnly !== undefined
							? { enabledOnly: params.enabledOnly }
							: {}),
					})
					.filter((rule) => rule.role === 'all')
			} else {
				const loaded = ctx.project.store.listRoleRules(ctx.workId, {
					...(params.role ? { role: params.role } : {}),
					...(params.chapterId ? { chapterId: params.chapterId } : {}),
					...(params.enabledOnly !== undefined
						? { enabledOnly: params.enabledOnly }
						: {}),
				})
				rules = params.role
					? loaded.filter((rule) => rule.role === params.role)
					: loaded
			}

			const summaryLines =
				rules.length === 0
					? '当前筛选条件下暂无规则记录。'
					: rules
							.map(
								(rule, index) =>
									`${index + 1}. [${rule.ruleId}] (${ruleRoleLabel(rule.role)}｜${rule.enabled ? '已启用' : '已停用'}${rule.scopeChapterId ? `｜仅限章节 ${rule.scopeChapterId}` : ''}) ${rule.text}`,
							)
							.join('\n')

			return {
				content: [{ type: 'text', text: summaryLines }],
				details: {
					rules,
					filterRole: params.role,
					chapterId: params.chapterId,
				},
			}
		},
		present(_args, result, context) {
			if (context.status === 'error' || result?.isError) {
				return {
					kind: 'tool_result',
					status: 'error',
					title: '读取规则失败',
					summary: cardEcho(
						result?.content[0]?.type === 'text'
							? result.content[0].text
							: undefined,
						'无法读取角色规则列表。',
					),
				}
			}
			if (!result?.details) {
				return {
					kind: 'tool_result',
					status: 'running',
					title: '正在读取角色规则',
					summary: '正在查询当前作品的规则记录…',
				}
			}
			const { rules, filterRole, chapterId } = result.details
			const enabledCount = rules.filter((rule) => rule.enabled).length
			const fields: UiCardField[] = [
				{
					label: '查询范围',
					value: filterRole ? ruleRoleLabel(filterRole) : '当前可见规则',
				},
				{
					label: '规则数量',
					value: `共 ${rules.length} 条（已启用 ${enabledCount} 条）`,
				},
			]
			if (chapterId) {
				fields.push({
					label: '限定章节',
					value: sanitizeCardText(
						chapterDisplayLabel(ctx.project, ctx.workId, chapterId),
					),
				})
			}
			if (rules.length > 0) {
				fields.push({
					label: '规则预览',
					value: sanitizeCardText(
						rules
							.slice(0, 3)
							.map(
								(rule) =>
									`${ruleRoleLabel(rule.role)}：${resolveDisplayText(rule.text)}`,
							)
							.join('；'),
					),
				})
			}
			return {
				kind: 'tool_result',
				status: 'success',
				title: '角色规则列表',
				summary:
					rules.length === 0
						? '暂无匹配的角色规则。'
						: `共找到 ${rules.length} 条规则，其中 ${enabledCount} 条处于启用状态。`,
				fields,
				badges: [`${rules.length} 条规则`],
			}
		},
	})

	const rulesWrite = defineCrewTool<typeof rulesWriteSchema, RulesWriteDetails>(
		{
			name: 'rules_write',
			label: '维护角色规则',
			description:
				'新增、更新、启停或删除角色规则。非总控制片角色仅可修改自身角色规则，不可改动全体规则或其他角色规则。',
			parameters: rulesWriteSchema,
			executionMode: 'sequential',
			replay: 'never',
			async execute(_toolCallId, params: RulesWriteArgs, signal) {
				const requestedRole: RuleRole = params.targetRole ?? ctx.role
				if (ctx.role !== 'producer' && requestedRole !== ctx.role) {
					return errorToolResult(
						`越权操作已拦截：${roleDisplayName(ctx.role)}只能修改自身角色规则，无权写入「${ruleRoleLabel(requestedRole)}」规则。`,
						{
							action: params.action,
							ruleId: params.ruleId ?? '',
							targetRole: requestedRole,
							summaryText: '',
							proposalId: '',
						},
					)
				}

				if (params.action === 'add') {
					const text = params.text?.trim()
					if (!text) {
						return errorToolResult('新增规则时必须提供非空的规则文本。', {
							action: params.action,
							ruleId: '',
							targetRole: requestedRole,
							summaryText: '',
							proposalId: '',
						})
					}
					signal?.throwIfAborted()
					const created = ctx.project.store.addRoleRule({
						workId: ctx.workId,
						role: requestedRole,
						scopeChapterId: params.scopeChapterId ?? undefined,
						text,
						enabled: params.enabled ?? true,
						sourceSessionId: ctx.sessionId,
					})
					signal?.throwIfAborted()
					const { proposal } = recordExecutedAction(ctx.project, {
						workId: ctx.workId,
						sessionId: ctx.sessionId,
						actionKind: 'rules.write',
						targetKind: 'rule',
						targetId: created.ruleId,
						targetRevision: 1,
						title: `新增${ruleRoleLabel(created.role)}规则`,
						summary: `已新增规则：${created.text}`,
						change: { kind: 'text', before: '', after: created.text },
					})
					return {
						content: [
							{
								type: 'text',
								text: `已新增${ruleRoleLabel(created.role)}规则：${created.text}`,
							},
						],
						details: {
							action: 'add',
							ruleId: created.ruleId,
							targetRole: created.role,
							summaryText: created.text,
							proposalId: proposal.proposalId,
							enabled: created.enabled,
						},
					}
				}

				if (!params.ruleId) {
					return errorToolResult(
						'执行更新、启停或删除操作时必须指定规则编号。',
						{
							action: params.action,
							ruleId: '',
							targetRole: requestedRole,
							summaryText: '',
							proposalId: '',
						},
					)
				}

				const existing = ctx.project.store
					.listRoleRules(ctx.workId)
					.find((rule) => rule.ruleId === params.ruleId)
				if (!existing) {
					return errorToolResult(
						'未找到指定的规则记录，请先查看当前规则列表确认编号。',
						{
							action: params.action,
							ruleId: params.ruleId,
							targetRole: requestedRole,
							summaryText: '',
							proposalId: '',
						},
					)
				}

				if (ctx.role !== 'producer' && existing.role !== ctx.role) {
					return errorToolResult(
						`越权操作已拦截：${roleDisplayName(ctx.role)}无权操作属于「${ruleRoleLabel(existing.role)}」的规则。`,
						{
							action: params.action,
							ruleId: existing.ruleId,
							targetRole: existing.role,
							summaryText: '',
							proposalId: '',
						},
					)
				}

				if (params.action === 'update') {
					const nextText = params.text?.trim() ?? existing.text
					if (!nextText) {
						return errorToolResult('更新后的规则文本不能为空。', {
							action: 'update',
							ruleId: existing.ruleId,
							targetRole: existing.role,
							summaryText: '',
							proposalId: '',
						})
					}
					const nextChapter =
						params.scopeChapterId === undefined
							? existing.scopeChapterId
							: params.scopeChapterId
					const nextEnabled = params.enabled ?? existing.enabled
					const nextRole =
						ctx.role === 'producer' && params.targetRole
							? params.targetRole
							: existing.role
					signal?.throwIfAborted()
					ctx.project.store.deleteRoleRule(existing.ruleId)
					signal?.throwIfAborted()
					const updated = ctx.project.store.addRoleRule({
						ruleId: existing.ruleId,
						workId: ctx.workId,
						role: nextRole,
						scopeChapterId: nextChapter ?? undefined,
						text: nextText,
						enabled: nextEnabled,
						sourceSessionId: existing.sourceSessionId ?? ctx.sessionId,
						firstChapterEdit: existing.firstChapterEdit,
						now: existing.createdAt,
					})
					signal?.throwIfAborted()
					const { proposal } = recordExecutedAction(ctx.project, {
						workId: ctx.workId,
						sessionId: ctx.sessionId,
						actionKind: 'rules.write',
						targetKind: 'rule',
						targetId: updated.ruleId,
						targetRevision: 1,
						title: `更新${ruleRoleLabel(updated.role)}规则`,
						summary: `已更新规则为：${updated.text}`,
						change: {
							kind: 'text',
							before: existing.text,
							after: updated.text,
						},
					})
					return {
						content: [
							{
								type: 'text',
								text: `已更新规则：${updated.text}`,
							},
						],
						details: {
							action: 'update',
							ruleId: updated.ruleId,
							targetRole: updated.role,
							summaryText: updated.text,
							proposalId: proposal.proposalId,
							enabled: updated.enabled,
						},
					}
				}

				if (params.action === 'toggle') {
					signal?.throwIfAborted()
					const toggled = ctx.project.store.toggleRoleRule(
						existing.ruleId,
						params.enabled,
					)
					const stateText = toggled.enabled ? '已启用' : '已停用'
					signal?.throwIfAborted()
					const { proposal } = recordExecutedAction(ctx.project, {
						workId: ctx.workId,
						sessionId: ctx.sessionId,
						actionKind: 'rules.write',
						targetKind: 'rule',
						targetId: toggled.ruleId,
						targetRevision: 1,
						title: `${toggled.enabled ? '启用' : '停用'}${ruleRoleLabel(toggled.role)}规则`,
						summary: `规则「${toggled.text}」${stateText}。`,
						change: {
							kind: 'text',
							before: existing.enabled ? '启用' : '停用',
							after: toggled.enabled ? '启用' : '停用',
						},
					})
					return {
						content: [
							{
								type: 'text',
								text: `规则${stateText}。`,
							},
						],
						details: {
							action: 'toggle',
							ruleId: toggled.ruleId,
							targetRole: toggled.role,
							summaryText: toggled.text,
							proposalId: proposal.proposalId,
							enabled: toggled.enabled,
						},
					}
				}

				ctx.project.store.deleteRoleRule(existing.ruleId)
				signal?.throwIfAborted()
				const { proposal } = recordExecutedAction(ctx.project, {
					workId: ctx.workId,
					sessionId: ctx.sessionId,
					actionKind: 'rules.write',
					targetKind: 'rule',
					targetId: existing.ruleId,
					targetRevision: 1,
					title: `删除${ruleRoleLabel(existing.role)}规则`,
					summary: `已删除规则：${existing.text}`,
					change: { kind: 'text', before: existing.text, after: '' },
				})
				return {
					content: [
						{
							type: 'text',
							text: `已删除规则：${existing.text}`,
						},
					],
					details: {
						action: 'remove',
						ruleId: existing.ruleId,
						targetRole: existing.role,
						summaryText: existing.text,
						proposalId: proposal.proposalId,
					},
				}
			},
			present(_args, result, context) {
				if (context.status === 'error' || result?.isError) {
					return {
						kind: 'tool_result',
						status: 'error',
						title: '规则修改失败',
						summary: cardEcho(
							result?.content[0]?.type === 'text'
								? result.content[0].text
								: undefined,
							'修改角色规则时发生错误。',
						),
					}
				}
				if (!result?.details) {
					return {
						kind: 'tool_result',
						status: 'running',
						title: '正在更新角色规则',
						summary: '正在校验权限并写入规则…',
					}
				}
				const { details } = result
				const actionTitleMap: Record<RulesWriteArgs['action'], string> = {
					add: '已新增角色规则',
					update: '已更新角色规则',
					toggle: details.enabled ? '已启用角色规则' : '已停用角色规则',
					remove: '已删除角色规则',
				}
				return {
					kind: 'tool_result',
					status: 'success',
					title: actionTitleMap[details.action],
					summary: sanitizeCardText(
						resolveDisplayText(
							sanitizeCardText(
								details.summaryText || actionTitleMap[details.action],
							),
						),
					),
					fields: [
						{ label: '适用角色', value: ruleRoleLabel(details.targetRole) },
						{
							label: '规则内容',
							value: sanitizeCardText(resolveDisplayText(details.summaryText)),
						},
					],
				}
			},
		},
	)

	const writerConfigRead = defineCrewTool<
		typeof writerConfigReadSchema,
		WriterConfigReadDetails
	>({
		name: 'writer_config_read',
		label: '读取编剧配置',
		description:
			'读取总编剧的文风设定、创作约束、采样参数及后处理正则替换规则。',
		parameters: writerConfigReadSchema,
		executionMode: 'parallel',
		replay: 'safe',
		async execute() {
			if (ctx.role !== 'writer' && ctx.role !== 'producer') {
				return errorToolResult(
					`权限不足：仅总编剧与总控制片可读取编剧配置，当前角色为「${roleDisplayName(ctx.role)}」。`,
					{ config: DEFAULT_WRITER_CONFIG },
				)
			}
			const config = ctx.writerConfigStore
				? await ctx.writerConfigStore.read()
				: DEFAULT_WRITER_CONFIG
			return {
				content: [
					{
						type: 'text',
						text: `已读取编剧配置：文风「${config.style || '默认'}」，替换规则 ${config.replacements.length} 条。`,
					},
				],
				details: { config },
			}
		},
		present(_args, result, context) {
			if (context.status === 'error' || result?.isError) {
				return {
					kind: 'tool_result',
					status: 'error',
					title: '读取编剧配置失败',
					summary: cardEcho(
						result?.content[0]?.type === 'text'
							? result.content[0].text
							: undefined,
						'无法读取编剧配置。',
					),
				}
			}
			if (!result?.details) {
				return {
					kind: 'tool_result',
					status: 'running',
					title: '正在读取编剧配置',
					summary: '正在加载文风、采样参数与替换规则…',
				}
			}
			const { config } = result.details
			const samplingParts: string[] = []
			if (
				config.sampling?.temperature !== undefined &&
				config.sampling.temperature !== null
			) {
				samplingParts.push(`温度 ${config.sampling.temperature}`)
			}
			if (
				config.sampling?.topP !== undefined &&
				config.sampling.topP !== null
			) {
				samplingParts.push(`核采样 ${config.sampling.topP}`)
			}
			if (
				config.sampling?.maxOutputTokens !== undefined &&
				config.sampling.maxOutputTokens !== null
			) {
				samplingParts.push(`最大输出 ${config.sampling.maxOutputTokens}`)
			}
			return {
				kind: 'tool_result',
				status: 'success',
				title: '编剧配置概览',
				summary: `当前文风设定与 ${config.replacements.length} 条输出替换规则已就绪。`,
				fields: [
					{
						label: '文风设定',
						value: sanitizeCardText(config.style || '未单独设定'),
					},
					{
						label: '约束说明',
						value: sanitizeCardText(config.constraints || '无额外约束'),
					},
					{
						label: '采样参数',
						value:
							samplingParts.length > 0
								? samplingParts.join('，')
								: '使用模型默认值',
					},
					{
						label: '后处理替换',
						value: `共 ${config.replacements.length} 条规则`,
					},
				],
			}
		},
	})

	const writerConfigWrite = defineCrewTool<
		typeof writerConfigWriteSchema,
		WriterConfigWriteDetails
	>({
		name: 'writer_config_write',
		label: '更新编剧配置',
		description:
			'更新总编剧的文风设定、约束条件、采样参数（temperature/topP/maxOutputTokens）以及后处理正则替换规则。',
		parameters: writerConfigWriteSchema,
		executionMode: 'sequential',
		replay: 'never',
		async execute(_toolCallId, params: WriterConfigWriteArgs, signal) {
			if (ctx.role !== 'writer' && ctx.role !== 'producer') {
				return errorToolResult(
					`权限不足：仅总编剧与总控制片可修改编剧配置，当前角色为「${roleDisplayName(ctx.role)}」。`,
					{ config: DEFAULT_WRITER_CONFIG, proposalId: '', changedFields: [] },
				)
			}
			if (!ctx.writerConfigStore) {
				return errorToolResult(
					'当前会话未挂载编剧配置存储，无法保存文风或正则替换配置。',
					{ config: DEFAULT_WRITER_CONFIG, proposalId: '', changedFields: [] },
				)
			}

			const samplingError = validateSampling(params.sampling)
			if (samplingError) {
				return errorToolResult(samplingError, {
					config: DEFAULT_WRITER_CONFIG,
					proposalId: '',
					changedFields: [],
				})
			}

			if (params.replacements) {
				for (const rule of params.replacements) {
					const regexError = validateRegexRule(rule.find, rule.flags)
					if (regexError) {
						const prefix = rule.name ? `规则「${rule.name}」校验失败：` : ''
						return errorToolResult(`${prefix}${regexError}`, {
							config: DEFAULT_WRITER_CONFIG,
							proposalId: '',
							changedFields: [],
						})
					}
				}
			}

			const patch: Partial<WriterConfigSnapshot> = {}
			const changedFields: string[] = []
			if (params.style !== undefined) {
				patch.style = params.style
				changedFields.push('文风设定')
			}
			if (params.constraints !== undefined) {
				patch.constraints = params.constraints
				changedFields.push('约束说明')
			}
			if (params.sampling !== undefined) {
				patch.sampling = params.sampling
				changedFields.push('采样参数')
			}
			if (params.replacements !== undefined) {
				patch.replacements = params.replacements
				changedFields.push('后处理替换规则')
			}

			signal?.throwIfAborted()
			let proposalId: string | undefined
			const applyConfig = (
				before: WriterConfigSnapshot,
			): WriterConfigSnapshot => ({
				...before,
				...patch,
				...(patch.sampling && {
					sampling: { ...before.sampling, ...patch.sampling },
				}),
			})
			const updated = await ctx.writerConfigStore.update(applyConfig, {
				signal,
				onCommit(before) {
					proposalId = ctx.project.store.runInTransaction(
						() =>
							recordExecutedAction(ctx.project, {
								workId: ctx.workId,
								sessionId: ctx.sessionId,
								actionKind: 'writer.config.write',
								targetKind: 'rule',
								targetId: 'writer_config',
								targetRevision: 1,
								title: '更新编剧配置',
								summary:
									changedFields.length > 0
										? `已更新编剧配置：${changedFields.join('、')}。`
										: '已保存编剧配置。',
								change: fieldChanges(
									configFields(before),
									configFields(applyConfig(before)),
								),
							}).proposal.proposalId,
					)
				},
			})
			if (!proposalId) throw new Error('编剧配置未记录改动。')

			return {
				content: [
					{
						type: 'text',
						text:
							changedFields.length > 0
								? `已更新编剧配置（${changedFields.join('、')}）。`
								: '已确认编剧配置无变更。',
					},
				],
				details: {
					config: updated,
					proposalId,
					changedFields,
				},
			}
		},
		present(_args, result, context) {
			if (context.status === 'error' || result?.isError) {
				return {
					kind: 'tool_result',
					status: 'error',
					title: '编剧配置更新失败',
					summary: cardEcho(
						result?.content[0]?.type === 'text'
							? result.content[0].text
							: undefined,
						'保存编剧配置时出现校验或写入错误。',
					),
				}
			}
			if (!result?.details) {
				return {
					kind: 'tool_result',
					status: 'running',
					title: '正在更新编剧配置',
					summary: '正在校验正则规则与采样参数…',
				}
			}
			const { details } = result
			return {
				kind: 'tool_result',
				status: 'success',
				title: '编剧配置已更新',
				summary:
					details.changedFields.length > 0
						? `已完成以下配置更新：${details.changedFields.join('、')}。`
						: '编剧配置已保存。',
				fields: [
					{
						label: '变更项',
						value:
							details.changedFields.length > 0
								? details.changedFields.join('、')
								: '无新增变更',
					},
					{
						label: '文风设定',
						value: sanitizeCardText(details.config.style || '未单独设定'),
					},
					{
						label: '替换规则数',
						value: `${details.config.replacements.length} 条`,
					},
				],
			}
		},
	})

	return [
		rulesList,
		rulesWrite,
		writerConfigRead,
		writerConfigWrite,
	] as CrewTool[]
}
