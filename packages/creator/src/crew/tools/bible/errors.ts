import type { AgentToolResult } from '@earendil-works/pi-agent-core'
import { sanitizeCardText, type UiCard } from '../../../agent-runtime'
import type { BibleEntryValidationError } from '../../../domain/bible'
import { DomainProjectError, isFsError } from '../../../domain/project'

export function translateBibleError(error: unknown, fallback: string): string {
	if (
		(error instanceof DOMException || error instanceof Error) &&
		error.name === 'AbortError'
	) {
		return '本次操作已取消，请重新发起任务。'
	}
	if (isFsError(error, 'ENOENT')) {
		return '未找到对应的设定集或大纲文件，请先确认工程是否已完成初始化。'
	}
	if (error instanceof DomainProjectError) {
		switch (error.code) {
			case 'invalid_document':
				return '设定条目字段不完整或格式不符合规范，请补充必填字段（如编号、名称或词条译名）后重试。'
			case 'not_found':
				return '找不到指定的作品或设定条目记录，请核对编号后重试。'
			case 'path_escape':
				return '目标设定文件路径超出工程目录范围，操作已被拦截。'
			default:
				return fallback
		}
	}
	if (error instanceof Error) {
		const msg = error.message.trim()
		if (
			msg.length > 0 &&
			!/\b(?:ENOENT|EACCES|EPERM|E_[A-Z0-9_]+|invalid_document)\b/.test(msg) &&
			!/^\s+at\s+\S+/m.test(msg) &&
			!msg.startsWith('{')
		) {
			return msg
		}
	}
	return fallback
}

export const BIBLE_FIELD_LABELS: Record<string, string> = {
	id: '编号',
	status: '状态',
	name: '名称',
	originalName: '原文名',
	aliases: '别名',
	identity: '身份',
	stature: '身高比例',
	personality: '性格',
	speech: '说话方式',
	figure: '人物标签',
	major: '主要角色标记',
	appearance: '外形',
	description: '描述',
	anchorFeatures: '锚点特征',
	keyColors: '主色',
	sources: '来源标注',
	hair: '发色',
	eyes: '瞳色',
	clothing: '服装色',
	costumes: '服装',
	eventOnly: '仅用于事件插画',
	expressions: '表情',
	references: '参考图',
	path: '路径',
	assetType: '资产类型',
	tags: '标签',
	gender: '性别',
	age: '年龄段',
	origin: '来源',
	reuse: '复用标记',
	voice: '台词样本',
	samples: '样本',
	notes: '备注',
	paragraphId: '段落',
	quote: '引文',
	evidence: '原文证据',
	knows: '已知情报',
	fact: '情报',
	changes: '变更记录',
	field: '字段',
	value: '值',
	chapterId: '所属章节',
	firstSeenChapter: '首次出现章节',
	revealedChapter: '揭示章节',
	conflict: '冲突说明',
	from: '起点角色',
	to: '终点角色',
	variants: '变体',
	event: '事件',
	storyTime: '故事时间',
	plantedChapter: '埋设章节',
	resolvedChapter: '揭示章节',
	narration: '叙述风格',
	supplement: '补充要求',
	source: '来源',
	kind: '类型',
	styleId: '画风编号',
	version: '版本',
	noReferenceImage: '无参考图标记',
	original: '原文',
	written: '译名',
	pronunciation: '注音',
	category: '分类',
	note: '备注',
	entries: '条目列表',
	speakerId: '说话人',
	text: '文本',
	label: '标签',
	title: '标题',
}

/** 校验路径段 → 中文字段名；未收录的英文段一律归为「子字段」，绝不回显英文。 */
function bibleFieldLabel(path: string): string {
	const segments = path.split('/').filter(Boolean)
	if (segments.length === 0) {
		return '条目'
	}
	return segments
		.map((seg) => {
			if (/^\d+$/.test(seg)) {
				return `第 ${Number(seg) + 1} 项`
			}
			return (
				BIBLE_FIELD_LABELS[seg] ?? (/^[\x20-\x7e]+$/.test(seg) ? '子字段' : seg)
			)
		})
		.join(' 的 ')
}

function bibleKeywordAdvice(keyword: string, message: string): string {
	if (keyword === 'required') {
		return '缺少必填字段'
	}
	if (keyword === 'type' || message.startsWith('expected ')) {
		if (message.startsWith('expected string')) {
			return '应填写文本'
		}
		if (
			message.startsWith('expected integer') ||
			message.startsWith('expected number')
		) {
			return '应填写数字'
		}
		if (message.startsWith('expected array')) {
			return '应填写列表'
		}
		if (message.startsWith('expected boolean')) {
			return '应填写是/否'
		}
		if (message.startsWith('expected object')) {
			return '应填写结构体'
		}
		return '类型不正确'
	}
	if (keyword === 'enum' || keyword === 'const' || keyword === 'oneOf') {
		return '取值不在允许范围内'
	}
	if (keyword === 'minimum' || keyword === 'maximum') {
		return '数值超出允许范围'
	}
	if (keyword === 'minLength' || keyword === 'maxLength') {
		return '长度不符合要求'
	}
	if (keyword === 'minItems' || keyword === 'maxItems') {
		return '条目数量不符合要求'
	}
	if (keyword === 'pattern' || keyword === 'format') {
		return '格式不正确'
	}
	return '不符合格式要求'
}

export function describeBibleValidation(
	error: BibleEntryValidationError,
	modelFacing: boolean,
): string {
	const fields = error.issues.map(({ path, keyword, message }) => {
		const fieldPath =
			modelFacing && path ? `（entry${path.replaceAll('/', '.')}）` : ''
		return `字段「${bibleFieldLabel(path)}」${bibleKeywordAdvice(keyword, message)}${fieldPath}`
	})
	return `设定条目未保存：${fields.join('；')}。请补齐或修正上述字段，不要原样重试。`
}

export function errorResult<TDetails>(
	message: string,
	details: TDetails,
): AgentToolResult<TDetails> {
	return {
		isError: true,
		content: [{ type: 'text', text: message }],
		details,
	}
}

export function errorCard(title: string, summary: string): UiCard {
	return {
		kind: 'tool_result',
		status: 'error',
		title: sanitizeCardText(title),
		summary: sanitizeCardText(summary),
	}
}
