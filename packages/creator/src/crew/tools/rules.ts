import { randomUUID } from 'node:crypto'
import {
	arr,
	bool,
	nullable,
	obj,
	oneOf,
	opt,
	type Static,
	str,
} from '@earendil-works/pi-schema'
import {
	type CrewTool,
	defineCrewTool,
	persistUiCard,
	recordExecutedAction,
	sanitizeCardText,
	type UiCard,
	type UiCardField,
} from '../../agent-runtime'
import { crewRoleTitles } from '../../contract/refs'
import {
	chapterDisplayLabel,
	createDisplayTextResolver,
} from '../../domain/assets'
import type { RuleChange } from '../../domain/decisions'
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

export interface WriterConfigSnapshot {
	style: string
	constraints: string
	replacements: WriterReplacementRule[]
}

function configFields(config: WriterConfigSnapshot) {
	return {
		文风设定: config.style,
		约束说明: config.constraints,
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

export function ruleRoleLabel(role: RuleRole): string {
	return role === 'all' ? '全组' : crewRoleTitles[role]
}

function validateRegexRule(find: string, flags?: string): string | null {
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
	example: opt(str({ minLength: 1 })),
	scopeChapterId: opt(nullable(str({ minLength: 1 }))),
	enabled: opt(bool()),
})

type RulesWriteArgs = Static<typeof rulesWriteSchema>

interface RulesWriteDetails {
	action: RulesWriteArgs['action']
	ruleId: string
	targetRole: RuleRole
	summaryText: string
	card?: UiCard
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

const writerConfigWriteSchema = obj({
	style: opt(str()),
	constraints: opt(str()),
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
	replacements: [],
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
			label: '建议修改角色规则',
			description:
				'向创作者建议新增、更新、启停或删除本作规则，可用 example 举例。仅创作者在卡片上采纳后才生效，无须停下制作。默认仅限自身；制片操作其他职务或全体规则时须明确 targetRole。',
			parameters: rulesWriteSchema,
			executionMode: 'sequential',
			replay: 'never',
			async execute(_toolCallId, params: RulesWriteArgs, signal) {
				const { project, workId, sessionId, role } = ctx
				const { action, targetRole = role } = params
				const fail = (message: string) =>
					errorToolResult(message, {
						action,
						ruleId: params.ruleId ?? '',
						targetRole,
						summaryText: '',
						proposalId: '',
					})
				const session = project.store.getSession(sessionId)
				if (
					session?.workId !== workId ||
					session.role !== role ||
					(role !== 'producer' && targetRole !== role)
				)
					return fail('越权操作已拦截：只能为当前作品和授权职务提出规则建议。')
				const before =
					action === 'add'
						? null
						: project.store
								.listRoleRules(workId)
								.find(
									(r) => r.ruleId === params.ruleId && r.role === targetRole,
								)
				if (before === undefined)
					return fail('未找到该职务的规则，请先核对规则编号和适用职务。')
				const editing = action === 'add' || action === 'update'
				const text = (editing ? params.text?.trim() : undefined) ?? before?.text
				if (!text) return fail('请提供非空的规则文本。')
				const scopeChapterId =
					editing && params.scopeChapterId !== undefined
						? params.scopeChapterId
						: (before?.scopeChapterId ?? null)
				if (
					scopeChapterId !== null &&
					!project.store.getChapter(workId, scopeChapterId)
				)
					return fail('找不到本作的指定章节，请核对适用章节。')
				const enabled =
					params.enabled ??
					(action === 'toggle' ? !before?.enabled : (before?.enabled ?? true))
				const change: RuleChange = {
					action,
					requestedByRole: role,
					before,
					after:
						action === 'remove'
							? null
							: { role: targetRole, text, scopeChapterId, enabled },
				}
				const verb = {
					add: '新增',
					update: '更新',
					toggle: enabled ? '启用' : '停用',
					remove: '删除',
				}[action]
				const work = project.store.getWork(workId)
				if (!work) return fail('找不到当前作品。')
				const chapter = (id: string | null) =>
					id === null ? '全作' : chapterDisplayLabel(project, workId, id)
				const fields: UiCardField[] = [
					{ label: '作品', value: work.title },
					{ label: '适用职务', value: ruleRoleLabel(targetRole) },
					{
						label: '适用章节',
						value:
							before && before.scopeChapterId !== scopeChapterId
								? `${chapter(before.scopeChapterId)} → ${chapter(scopeChapterId)}`
								: chapter(scopeChapterId),
					},
				]
				if (before && before.text !== text)
					fields.push({ label: '原规则', value: before.text })
				fields.push({ label: '规则内容', value: text })
				if (editing)
					fields.push({ label: '采纳后', value: enabled ? '启用' : '停用' })
				const example = params.example?.trim()
				if (example) fields.push({ label: '示例', value: example })
				const ruleId = before?.ruleId ?? randomUUID()
				const proposalId = randomUUID()
				const title = `建议${verb}创作规则`
				const summary =
					action === 'remove'
						? '采纳后将从作品设置中删除这条规则。'
						: '采纳后可在作品设置中管理这条规则。'
				const card: UiCard = {
					cardId: proposalId,
					kind: 'proposal',
					status: 'pending_confirm',
					title,
					summary,
					fields,
				}
				signal?.throwIfAborted()
				project.store.runInTransaction(() => {
					const entry = persistUiCard(project, sessionId, card, {
						actor: 'assistant',
					})
					project.store.createProposal({
						proposalId,
						workId,
						sessionId,
						entryId: entry.entryId,
						actionKind: 'rules.write',
						targetKind: 'rule',
						targetId: ruleId,
						targetRevision: before?.createdAt ?? 0,
						summary: { title, summary, fields, payload: change },
					})
				})
				return {
					content: [
						{
							type: 'text',
							text: `已提交「${title}」，尚未生效。请继续当前任务，不要代替创作者确认。`,
						},
					],
					details: {
						action,
						ruleId,
						targetRole,
						summaryText: text,
						proposalId,
						enabled: change.after?.enabled,
						card,
					},
				}
			},
			present(_args, result, context) {
				if (context.status === 'error' || result?.isError) {
					return {
						kind: 'tool_result',
						status: 'error',
						title: '提交规则建议失败',
						summary: cardEcho(
							result?.content[0]?.type === 'text'
								? result.content[0].text
								: undefined,
							'修改角色规则时发生错误。',
						),
					}
				}
				return (
					result?.details?.card ?? {
						kind: 'tool_result',
						status: 'running',
						title: '正在整理规则建议',
						summary: '正在核对适用范围…',
					}
				)
			},
		},
	)

	const writerConfigRead = defineCrewTool<
		typeof writerConfigReadSchema,
		WriterConfigReadDetails
	>({
		name: 'writer_config_read',
		label: '读取编剧配置',
		description: '读取总编剧的文风设定、创作约束及后处理正则替换规则。',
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
					summary: '正在加载文风与替换规则…',
				}
			}
			const { config } = result.details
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
		description: '更新总编剧的文风设定、约束条件以及后处理正则替换规则。',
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
					summary: '正在校验正则规则…',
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
