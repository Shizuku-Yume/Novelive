import { readFileSync } from 'node:fs'
import {
	commandErrorCodes,
	crewErrorCodes,
	importErrorCodes,
	shareErrorCodes,
	stateErrorCodes,
} from '../../packages/creator/src/contract/errors'
import { ALL_CREW_TOOL_NAMES } from '../../packages/creator/src/crew/tools'

export type Jsonish =
	| string
	| number
	| boolean
	| null
	| undefined
	| Jsonish[]
	| { [key: string]: Jsonish }

/**
 * 界面可见文案里绝对不允许出现的内容：工具名、内部编号、UUID、
 * 资产键、英文参数名与成句英文。
 */
export const LEAK_FORBIDDEN_RES: ReadonlyArray<{
	label: string
	re: RegExp
}> = [
	{ label: '章节编号', re: /\bch\d{3,}\b/u },
	{ label: '段落编号', re: /\bp\d{3,}\b/u },
	{ label: '场景编号', re: /\bsc\d{3,}\b/u },
	{ label: '卷编号', re: /\bvol-?\d+\b/u },
	{
		label: 'UUID',
		re: /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/iu,
	},
	{
		label: '内部字段名',
		re: /\b(?:chapterId|assetId|versionId|workId|sessionId|entryId|proposalId|stepId|targetId|actionKind|scopeId|sceneId|lineId|paragraphId|illustrationId|entry\.id)\b/u,
	},
	{
		label: '英文成句',
		re: /\b[A-Za-z]{3,}(?:\s+[A-Za-z']{2,}){3,}\b/u,
	},
	{ label: '错误码', re: /\b(?:ENOENT|EACCES|EPERM|SQLITE_\w+|TypeError)\b/u },
	{ label: '资产键', re: /\b[a-z][a-z0-9_-]*(?:\/[a-z0-9_-]+)+\b/u },
	{
		label: '内部流程措辞',
		re: /门禁|步骤表|流程调度|触发原因|无需人工干预|放行/u,
	},
	{ label: '内部焦点标记', re: /\[定位焦点\]/u },
	{
		label: '剧本场景标记',
		re: /^\s*scene\s+\S[^\n]*\n\s*source\s+\S/mu,
	},
	{ label: '剧本来源标记', re: /^\s*source\s+p\d{3,}/mu },
	{ label: '剧本指令行', re: /^\s*@[a-z]+(?:\s|$)/mu },
	{ label: '剧本行号', re: /#\d{4}\b/u },
]

export const LEAK_TOOL_NAME_RES = ALL_CREW_TOOL_NAMES.map((name) => ({
	label: `工具名 ${name}`,
	re: new RegExp(`\\b${name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`, 'u'),
}))

/**
 * 机器句柄白名单：这些字段的值是前端做导航定位与动作回传的不透明标识
 * （锚点/焦点 id、提案与条目 id、画布项句柄、卡片动作 payload、工具调用
 * 句柄、文件与传输地址、枚举类机器词），不参与渲染。白名单以外的所有
 * 字符串都按创作者可见文案扫描。
 */
export const LEAK_MACHINE_HANDLE_KEYS: Record<string, true> = {
	// 导航/定位句柄：id 类字段
	entryId: true,
	candidateIds: true,
	sessionId: true,
	linkedSessionId: true,
	activeSessionId: true,
	sourceSessionId: true,
	proposalId: true,
	workId: true,
	activeWorkId: true,
	volumeId: true,
	anchorId: true,
	chapterId: true,
	scopeChapterId: true,
	targetId: true,
	itemId: true,
	assetId: true,
	cardId: true,
	versionId: true,
	sceneId: true,
	sentenceId: true,
	ruleId: true,
	stepId: true,
	id: true,
	field: true,
	// 动作回传与工具调用句柄
	actionKind: true,
	actionType: true,
	payload: true,
	assetIds: true,
	toolName: true,
	toolCallId: true,
	// 文件与传输地址
	relativePath: true,
	url: true,
	attachmentUrl: true,
	cachePath: true,
	mimeType: true,
	// 枚举/机器词（单 token，界面另行映射为中文）
	kind: true,
	status: true,
	state: true,
	slotState: true,
	role: true,
	actor: true,
	origin: true,
	anchorKind: true,
	targetKind: true,
	messageRole: true,
	syncKind: true,
	gate: true,
	preset: true,
	batchingMode: true,
	sourceScope: true,
	format: true,
	type: true,
	// 编剧提交的剧本原稿：时间线里折叠展示的原文，本身就是要给创作者看的内容
	scriptDraft: true,
}

export interface ScannedString {
	key: string
	value: string
	binaryPreview?: true
}

// 只识别卡片绑定的静态 WebP。严格校验编码、容器长度和图像块，
// 不让仅带 data URI 前缀的文案、截断数据或额外尾串绕过扫描。
function isWebpPreview(value: string): boolean {
	const prefix = 'data:image/webp;base64,'
	if (!value.startsWith(prefix)) return false
	const encoded = value.slice(prefix.length)
	const bytes = Buffer.from(encoded, 'base64')
	if (
		bytes.length < 26 ||
		bytes.toString('base64') !== encoded ||
		bytes.toString('latin1', 0, 4) !== 'RIFF' ||
		bytes.readUInt32LE(4) !== bytes.length - 8 ||
		bytes.toString('latin1', 8, 12) !== 'WEBP'
	)
		return false
	for (let offset = 12; offset + 8 <= bytes.length; ) {
		const type = bytes.toString('latin1', offset, offset + 4)
		const size = bytes.readUInt32LE(offset + 4)
		const data = offset + 8
		offset = data + size + (size % 2)
		if (offset > bytes.length) return false
		if (type === 'VP8X' && size === 10 && offset === 30) continue
		if (type === 'ALPH' && size > 0 && data === 38) continue
		if (offset !== bytes.length) return false
		return (
			(type === 'VP8 ' &&
				size >= 10 &&
				bytes.readUIntBE(data + 3, 3) === 0x9d012a) ||
			(type === 'VP8L' && size >= 5 && bytes[data] === 0x2f)
		)
	}
	return false
}

/** 递归收集 DTO 里所有字符串值及其所在字段名（数组元素取父字段名）。 */
export function collectDtoStrings(
	node: Jsonish,
	key = '',
	out: ScannedString[] = [],
): ScannedString[] {
	if (typeof node === 'string') {
		out.push({ key, value: node })
		return out
	}
	if (Array.isArray(node)) {
		for (const item of node) collectDtoStrings(item, key, out)
		return out
	}
	if (node !== null && typeof node === 'object') {
		for (const [k, v] of Object.entries(node)) {
			if (
				key === 'change' &&
				node.kind === 'image' &&
				(k === 'before' || k === 'after') &&
				typeof v === 'string' &&
				isWebpPreview(v)
			) {
				out.push({ key: k, value: v, binaryPreview: true })
				continue
			}
			collectDtoStrings(v, k, out)
		}
	}
	return out
}

/**
 * 全量 DTO 扫描：除机器句柄和已验证的二进制缩略图外，所有字符串命中任一禁止项
 * 即记为泄漏，返回 `规则名 @字段 -> 值` 描述列表（空数组 = 零泄漏）。
 */
export function scanDtoForLeaks(node: Jsonish): string[] {
	const scanned = collectDtoStrings(node).filter(
		({ key, binaryPreview }) =>
			!binaryPreview && !LEAK_MACHINE_HANDLE_KEYS[key],
	)
	const leaks: string[] = []
	for (const { key, value } of scanned) {
		if (
			key === 'seriesId' &&
			/^series-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u.test(
				value,
			)
		)
			continue
		if (
			(key === 'originalChapterId' && /^ch\d+$/u.test(value)) ||
			(key === 'originalParagraphId' && /^p\d+$/u.test(value))
		)
			continue
		// K1、K2、K3、K5 的机读关联键只有在整个值恰为 UUID 时才不当作可见文字。
		if (
			[
				'sourceWorkId',
				'importId',
				'scopeId',
				'publicationId',
				'attemptId',
				'failedAttemptId',
				'groupId',
				'lastEntryId',
				'tailEntryId',
				'taskId',
				'executionId',
				'replyToEntryId',
				'resumesExecutionId',
				'gateId',
				'partId',
				'blockingItemIds',
				'activeTaskIds',
			].includes(key) &&
			/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u.test(
				value,
			)
		)
			continue
		for (const { label, re } of [
			...LEAK_FORBIDDEN_RES,
			...LEAK_TOOL_NAME_RES,
		]) {
			if (re.test(value)) {
				leaks.push(`${label} @${key} -> ${JSON.stringify(value)}`)
			}
		}
	}
	return leaks
}

export const renderedLocales = ['zh-CN', 'zh-TW', 'en', 'ja'] as const
export type RenderedLocale = (typeof renderedLocales)[number]

const renderedErrorCodes = new RegExp(
	'\\b(?:' +
		[
			...new Set(
				[
					...commandErrorCodes,
					...crewErrorCodes,
					...importErrorCodes,
					...stateErrorCodes,
					...shareErrorCodes,
				].filter((code) => code.includes('_')),
			),
			'ENOENT',
			'EACCES',
			'EPERM',
			'ECONNREFUSED',
			'ETIMEDOUT',
			'SQLITE_\\w+',
			'TypeError',
			'SyntaxError',
		].join('|') +
		')\\b',
	'u',
)

const renderedOnly = [
	{
		label: '未处理的错误栈',
		re: /^\s*(?:Error|[A-Z][A-Za-z]+Error)\s*:\s+\S|^[ \t]+at\s+[\w.]+\s+\([^\r\n]+:\d+:\d+\)/mu,
	},
	{
		label: '原始 JSON',
		re: /\{\s*"[^"\r\n]+(?:"\s*:|"\s*$)|"(?:[^"\\\r\n]|\\.)+"\s*:|^\s*(?:\{\s*\}|\[\s*(?:"|\{|(?:true|false|null|-?\d+(?:\.\d+)?)(?=\s*[,\]])|\]))|(?:详情|詳情|詳細|Details)\s*[:：]\s*\[\s*(?:[\]"{]|true|false|null|-?\d)/mu,
	},
	{ label: '英文内部错误码', re: renderedErrorCodes },
	{
		label: '内部字段名',
		re: /\b(?:attemptId|publicationId|requestKey|executionId|bindingRef|providerRef|sourceExecutionId|retry_approved_at|reasoning_content|tool_calls|tool_call_id)\b/u,
	},
	{
		label: '内部路径或素材键',
		re: /\b(?:cg|bg|asset)-ch\d{3,}(?:-[a-z\d]+)*\b|\b[a-z][a-z\d_-]+\/[a-z\d_-]+\/[a-z\d_-]+\b/u,
	},
] as const

/**
 * 对真实渲染的文本检查，不给可见文案应用 DTO 机读字段白名单。
 * 英文界面可有正常英文句子；JSON、工具、内部字段、编号及错误码仍照查。
 * 结果只输出规则和行号，避免把泄漏原值带进测试日志。
 */
export function scanRenderedCopy(text: string) {
	const rules = [
		...LEAK_FORBIDDEN_RES.filter(
			({ label }) =>
				label !== '资产键' && label !== '错误码' && label !== '英文成句',
		),
		...renderedOnly,
		...LEAK_TOOL_NAME_RES,
	]
	return rules.flatMap(({ label, re }) => {
		const match = re.exec(text)
		return match
			? [{ label, line: text.slice(0, match.index).split('\n').length }]
			: []
	})
}

// node --import tsx tests/unit/leak-scan.ts < rendered-copy.txt
if (import.meta.main) {
	const findings = scanRenderedCopy(readFileSync(0, 'utf8'))
	for (const { label, line } of findings) console.error(`${line}: ${label}`)
	process.exitCode = findings.length ? 1 : 0
}
