/**
 * 创作者可见文案中的内部标识 → 展示名解析。
 *
 * 合约 DTO、时间线条目与卡片字段绝不直接暴露 `ch0001`、`v0001`、`p0001`、
 * UUID 或 `traveler/coat/calm` 这类内部资产键；任何落库或下发的展示文本
 * 先经本模块翻译为章节标题、卷名、资产展示名或通用中文占位词。
 */
import { resolveInheritedBible } from '../bible'
import type { AnchorKind, DomainProject } from '../project'
import { listAssetCandidates } from './candidates'
import {
	assetCardLabel,
	assetCardLabelNamesFromBible,
	chapterHeading,
} from './labels'

/** 匹配正文里的内部标识：章/卷/段编号、旧 vol 前缀与 UUID。 */
const INTERNAL_ID_TOKEN_RE =
	/\b(?:[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}|ch\d{4,}|v\d{4,}|vol-?\d{3,}|p\d{4,}|sc\d{4,})\b/gu

/** 匹配形如 `traveler/coat/calm` 的资产键（含一到两级路径）。 */
const ASSET_KEY_TOKEN_RE = /[\w-]+(?:\/[\w-]+){1,2}/gu

/**
 * 章节编号 → 展示名（`第 N 章「章节标题」`；查不到记录时退化为序号或「对应章节」）。
 */
export function chapterDisplayLabel(
	project: DomainProject,
	workId: string,
	chapterId: string,
): string {
	const chapter = project.store.getChapter(workId, chapterId)
	if (chapter) {
		return chapterHeading(chapter)
	}
	const seqMatch = /^ch(\d+)$/.exec(chapterId.trim())
	if (seqMatch) {
		return `第 ${Number(seqMatch[1])} 章`
	}
	return '对应章节'
}

/**
 * 卷编号 → 展示名（`第 N 卷`；无法识别时「本卷」）。
 */
export function volumeDisplayLabel(volumeId: string): string {
	const match = /^(?:v|vol-?)(\d+)$/.exec(volumeId.trim())
	if (match) {
		return `第 ${Number(match[1])} 卷`
	}
	return '本卷'
}

/**
 * 段落编号 → 展示名（`第 N 段`；无法识别时「对应段落」）。
 */
export function paragraphDisplayLabel(paragraphId: string): string {
	const match = /^p(\d+)$/.exec(paragraphId.trim())
	if (match) {
		return `第 ${Number(match[1])} 段`
	}
	return '对应段落'
}

/**
 * 场景编号 → 展示名（`场景 N`；无法识别时「对应场景」）。
 */
export function sceneDisplayLabel(sceneId: string): string {
	const match = /^sc(\d+)$/.exec(sceneId.trim())
	if (match) {
		return `场景 ${Number(match[1])}`
	}
	return '对应场景'
}

/** 导演登记素材时起的名字；传人物或地点编号时取它名下第一份。 */
export function plannedAssetName(
	project: Pick<DomainProject, 'database'>,
	workId: string,
	assetId: string,
): string | undefined {
	const name = project.database
		.prepare(`SELECT json_extract(metadata_json,'$.name') AS name FROM asset
			WHERE work_id=? AND (asset_id=? OR substr(asset_id,1,length(?)+1)=?||'/')
			AND name IS NOT NULL ORDER BY rowid LIMIT 1`)
		.get(workId, assetId, assetId, assetId)?.name
	return name ? String(name) : undefined
}

/**
 * 资产键 → 展示名：先用登记时起的名字，再查设定集；都没有时返回中文占位词。
 */
export function workAssetLabel(
	project: Pick<DomainProject, 'database'>,
	workId: string,
	assetId: string,
): string {
	const planned = plannedAssetName(project, workId, assetId)
	if (planned) return planned
	const entries = project.database
		.prepare(`SELECT b.domain,b.body FROM work w JOIN bible_object b ON b.scope IN
			('', 'volumes/' || w.volume_id || '/', 'volumes/' || w.volume_id || '/works/' || w.work_id || '/')
			WHERE w.work_id=? AND b.domain IN ('character','location') AND b.object_id=?
			ORDER BY length(b.scope)`)
		.all(workId, assetId.split('/')[0])
	const named = (domain: string) =>
		entries
			.filter((entry) => entry.domain === domain)
			.map((entry) => JSON.parse(String(entry.body)))
	return assetCardLabel(
		assetId,
		assetCardLabelNamesFromBible({
			character: named('character'),
			location: named('location'),
		}),
	)
}

/** 剧本里的说话人：设定集的名字，其次登记路人时起的名字。 */
function speakerLabel(
	project: Pick<DomainProject, 'database'>,
	workId: string,
	id: string,
	through?: ReadonlySet<string>,
) {
	const row = project.database
		.prepare(`SELECT json_extract(b.body,'$.name') AS name, json_extract(b.body,'$.firstSeenChapter') AS debut, json_extract(b.body,'$.revealedChapter') AS reveal FROM work w JOIN bible_object b ON b.scope IN
			('', 'volumes/' || w.volume_id || '/', 'volumes/' || w.volume_id || '/works/' || w.work_id || '/')
			WHERE w.work_id=? AND b.domain='character' AND b.object_id=?
			ORDER BY length(b.scope) DESC LIMIT 1`)
		.get(workId, id)
	if (
		through &&
		(!row?.name ||
			(row.debut && !through.has(String(row.debut))) ||
			(row.reveal && !through.has(String(row.reveal))))
	)
		return '角色'
	return row?.name
		? String(row.name)
		: (plannedAssetName(project, workId, id) ?? '角色')
}

/** 剧本改动对照里的编号换成名字：带斜杠的是素材，其余是说话人。 */
export function scriptLabeler(
	project: Pick<DomainProject, 'database'>,
	workId: string,
	through?: ReadonlySet<string>,
) {
	return (id: string) =>
		id.includes('/') || id.startsWith('cg-')
			? through
				? '素材'
				: workAssetLabel(project, workId, id)
			: speakerLabel(project, workId, id, through)
}

/** 提案目标等按类型给出展示名；查不到时退回目标类型的通用中文词。 */
export function proposalTargetDisplayLabel(
	project: DomainProject,
	workId: string,
	targetKind: string,
	targetId: string,
): string {
	switch (targetKind) {
		case 'chapter':
			return chapterDisplayLabel(project, workId, targetId)
		case 'asset':
			return workAssetLabel(project, workId, targetId)
		case 'work': {
			const work = project.store.getWork(workId)
			return work && targetId === workId ? `「${work.title}」` : '当前作品'
		}
		case 'workflow':
			return '制作流程'
		case 'bible':
			return '设定集'
		case 'rule':
			return '长期规则'
		default:
			return '对应目标'
	}
}

/** 提案动作类型 → 中文展示名；未知类型一律退回通用词，绝不透出原 actionKind。 */
export function actionKindDisplayLabel(actionKind: string): string {
	if (actionKind.startsWith('edit_scene:')) {
		return '场景精修'
	}
	if (actionKind.startsWith('bible_resolve_conflict:')) {
		return '设定冲突处理'
	}
	if (actionKind.startsWith('bible_write:')) {
		return '设定写入'
	}
	if (actionKind.startsWith('source_edit_volumes:')) {
		return '分卷调整'
	}
	if (actionKind.startsWith('source_screen_illustrations:')) {
		return '原作插图筛选'
	}
	switch (actionKind) {
		case 'text_replace':
			return '全书替换'
		case 'redo_chapter':
			return '重做章节'
		case 'resynthesize_volume':
			return '重整设定与队列'
		case 'batch_redraw':
			return '批量重绘'
		case 'repaint':
			return '重画画面'
		case 'restage_chapter':
			return '重排演出'
		case 'art.desensitize':
			return '换画法重画'
		case 'workflow.gate_approve':
			return '制作进度确认'
		case 'workflow.update_plan':
			return '更新工作流'
		case 'workflow.update_work_settings':
			return '更新作品设置'
		case 'workflow.finalize_canvas':
			return '封版定稿'
		case 'rules.write':
			return '更新角色规则'
		case 'propose_marks':
			return '自定义标记提案'
		case 'writer.config.write':
			return '编剧配置'
		case 'downstream_chapter_rework':
			return '下游章节返工'
		default:
			return '制作提案'
	}
}

/**
 * 会话锚点 → 展示名（供会话标题使用）。import/work/style 锚点不带 id。
 * 角色/场景锚点优先取设定集中的中文名，其次按资产键映射，绝不回退原键。
 */
export async function anchorDisplayLabel(
	project: DomainProject,
	workId: string,
	anchorKind: AnchorKind,
	anchorId: string,
): Promise<string> {
	switch (anchorKind) {
		case 'chapter':
			return chapterDisplayLabel(project, workId, anchorId)
		case 'volume':
			return volumeDisplayLabel(anchorId)
		case 'character':
		case 'location': {
			const bible = await resolveInheritedBible(project, {
				level: 'work',
				volumeId: project.store.getWork(workId)?.volumeId ?? 'v0001',
				workId,
			})
			const entry =
				anchorKind === 'character'
					? bible.character.find((item) => item.id === anchorId)
					: bible.location.find((item) => item.id === anchorId)
			if (entry?.name) {
				return entry.name
			}
			return workAssetLabel(project, workId, anchorId)
		}
		case 'cg':
		case 'style':
			return workAssetLabel(project, workId, anchorId)
		default:
			return project.store.getWork(workId)?.title ?? '当前作品'
	}
}

/** 工具名替换正则按名称集合缓存，避免逐条 DTO 投影重复编译。 */
const TOOL_NAME_RE_CACHE = new Map<string, RegExp>()

function toolNameRegex(toolNames: readonly string[]): RegExp {
	const cacheKey = toolNames.join(' ')
	const cached = TOOL_NAME_RE_CACHE.get(cacheKey)
	if (cached) return cached
	const re = new RegExp(
		`\\b(?:${[...toolNames]
			.sort((a, b) => b.length - a.length)
			.map((name) => name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
			.join('|')})\\b`,
		'gu',
	)
	TOOL_NAME_RE_CACHE.set(cacheKey, re)
	return re
}

/**
 * 构造一个同步的展示文本净化器：把文本中残留的内部标识翻译为展示名。
 * 用于落库前与 DTO 下发前的兜底——生产侧仍应直接生成展示名。
 * `toolNames`/`toolLabel` 传入已注册工具名集合与中文展示名查询后，
 * 模型生成文本中出现的工具名会被替换成「展示名」（查不到时退回通用词）。
 */
export function createDisplayTextResolver(
	project: DomainProject,
	workId: string,
	options?: {
		toolNames?: readonly string[]
		toolLabel?: (toolName: string) => string | undefined
	},
): (text: string) => string {
	const knownAsset = project.database.prepare(
		'SELECT 1 FROM asset WHERE work_id=? AND asset_id=?',
	)
	const workTitle = project.store.getWork(workId)?.title
	const toolNameRe =
		options?.toolNames && options.toolNames.length > 0
			? toolNameRegex(options.toolNames)
			: undefined

	return (text: string): string => {
		if (!text) {
			return text
		}
		let out = text
		// 先处理 UUID：属于本作品的替换为作品名，其余的连同包裹括号一并移除。
		out = out.replace(
			/\b[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}\b/giu,
			(match) => (match === workId && workTitle ? `「${workTitle}」` : ''),
		)
		out = out.replace(/[（(「【]\s*[）)」】]/gu, '')
		// 已知资产键优先按精确集合替换（避免误伤普通 a/b 路径）。
		out = out.replace(ASSET_KEY_TOKEN_RE, (match) =>
			knownAsset.get(workId, match)
				? `「${workAssetLabel(project, workId, match)}」`
				: match,
		)
		// 已注册工具名整词替换为中文展示名；查不到展示名时退回通用词，绝不透出原名。
		if (toolNameRe) {
			out = out.replace(toolNameRe, (match) => {
				const label = options?.toolLabel?.(match)
				return label ? `「${label}」` : '对应工具'
			})
		}
		out = out.replace(INTERNAL_ID_TOKEN_RE, (match) => {
			if (/^ch\d+$/u.test(match)) {
				return chapterDisplayLabel(project, workId, match)
			}
			if (/^(?:v\d+|vol-?\d+)$/u.test(match)) {
				return volumeDisplayLabel(match)
			}
			if (/^p\d+$/u.test(match)) {
				return paragraphDisplayLabel(match)
			}
			if (/^sc\d+$/u.test(match)) {
				return sceneDisplayLabel(match)
			}
			return '对应对象'
		})
		return out
	}
}

export function assetCandidateDisplayLabel(
	project: DomainProject,
	workId: string,
	assetId: string,
	candidateId: string | undefined,
): string {
	const candidates = listAssetCandidates(project, workId, assetId)
	const index = candidates.findIndex(
		(candidate) => candidate.candidateId === candidateId,
	)
	if (index === -1) return '已生成'
	const state = candidates[index].state
	return `候选图 ${index + 1}（${state === 'adopted' ? '已采用' : state === 'rejected' ? '已弃用' : '待核对'}）`
}
