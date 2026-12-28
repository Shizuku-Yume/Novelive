import { sanitizeCardText } from '../../agent-runtime'
import type { SessionEntryDto } from '../../contract'
import {
	type ALL_CREW_TOOL_NAMES,
	ASSET_KIND_LABELS,
	ASSET_STATUS_LABELS,
	type AssetsAdoptDetails,
	type BibleReadDetails,
	type BibleResolveConflictDetails,
	type BibleSearchDetails,
	type BibleWriteDetails,
	type ChildInfo,
	COLLECTION_LABELS,
	type CraftReadDetails,
	type CrewStyleSummary,
	type EditSceneDetails,
	entryDisplayLabel,
	entrySummaryText,
	type ReadPlanDetails,
	type ReviewReturnToWriterDetails,
	type ReviewSubmitDetails,
	ruleRoleLabel as role,
	roleDisplayName,
	SCOPE_LEVEL_LABELS,
	type ScriptReadChapterDetails,
	type ScriptReadContextDetails,
	type ScriptSearchDetails,
	type SourceEditVolumesDetails,
	type SourceReadDetails,
	type SourceReadNotesDetails,
	type SourceScreenIllustrationsDetails,
	type SourceSearchDetails,
	stepLabel,
	type TextReplaceDetails,
	type UpdatePlanDetails,
	type UpdateWorkSettingsDetails,
	WORK_STATUS_LABELS,
	type WorkflowControlDetails,
	type WorkflowDispatchDetails,
	type WriterConfigSnapshot,
} from '../../crew/tools'
import {
	type AssetCandidate,
	chapterDisplayLabel,
	getAssetCandidate,
	paragraphDisplayLabel,
	sceneDisplayLabel,
	workAssetLabel,
} from '../../domain/assets'
import type {
	BibleCollectionName,
	BibleEntryByCollection,
} from '../../domain/bible'
import {
	illustrationFiles,
	type OriginalPicture,
} from '../../domain/illustrations'
import type {
	AssetRecord,
	CrewRole,
	DomainProject,
	ProposalRecord,
	RoleRuleRecord,
	RuleRole,
	WorkflowStep,
} from '../../domain/project'
import type { CrewHandlerContext } from './types'

type Activity = NonNullable<SessionEntryDto['activity']>
type Row = Activity['rows'][number]
type View = Pick<
	Activity,
	'title' | 'layout' | 'rows' | 'outcome' | 'publication'
>
type ToolName = (typeof ALL_CREW_TOOL_NAMES)[number]
type Projection = (
	details: Record<string, unknown>,
	context: Context,
) => Activity | undefined
type Picture = AssetRecord | AssetCandidate | OriginalPicture
type Context = {
	chapter: (id: string) => string
	asset: (id: string) => string
	image?: (row: Row, asset: Picture) => void
	candidate: (id: string) => AssetCandidate | undefined
}
const row = (
	label: string,
	value?: string,
	citation?: Row['citation'],
): Row => ({ label, value, citation })
const labeled = (label: string, value?: string): Row => ({
	label,
	value,
	copy: 'label',
})
const scope = (label: string, count: number) => `${label} · ${count} 项`
const verdict = {
	pending: '待确认',
	approved: '已批准',
	rejected: '已拒绝',
	executed: '已执行',
	conflict: '已变化',
	expired: '已失效',
}
const range = (from: string, to: string) =>
	from === to
		? paragraphDisplayLabel(from)
		: `${paragraphDisplayLabel(from)}至${paragraphDisplayLabel(to)}`

function readSource(d: SourceReadDetails, c: Context): View {
	if (!d.chapterId) {
		const ids = d.availableChapterIds ?? []
		return {
			layout: 'list',
			title: `查看目录 · ${ids.length} 章`,
			rows: [
				row('本卷', `${d.volumeChapterIds?.length ?? 0} 章`),
				...ids.map((id) => row(c.chapter(id))),
			],
		}
	}
	const ps = d.paragraphs ?? []
	const span = ps.length
		? range(ps[0].id, ps[ps.length - 1].id)
		: '当前范围无正文'
	return {
		layout: 'source',
		title: `读取「${d.title}」 · ${span}`,
		rows: [
			row(
				span,
				[
					`${ps.length} 段`,
					d.noteCount && `全章 ${d.noteCount} 条批注`,
					d.hasMore && '还有下页',
				]
					.filter(Boolean)
					.join(' · '),
			),
			...ps.map((p) => row(paragraphDisplayLabel(p.id), p.text, p.citation)),
		],
	}
}

function illustrations(d: SourceScreenIllustrationsDetails, c: Context): View {
	const labels = { keep: '保留', reject: '排除', pending: '待筛选' }
	const categories = {
		character: '角色',
		location: '场景',
		cg: '插画',
		style: '画风',
		other: '其他',
	}
	if (d.action === 'list') {
		const items = d.illustrations ?? []
		return {
			layout: 'list',
			title: `查看原作插图 · ${items.length} 张${d.nextOffset !== undefined ? ' · 还有下页' : ''}`,
			rows: items.map((item, i) =>
				row(
					`插图 ${i + 1} · ${labels[item.decision]}`,
					[
						item.chapterTitle,
						item.paragraphId && paragraphDisplayLabel(item.paragraphId),
						item.screenedBy === 'user' && '创作者已核对',
						item.problem,
					]
						.filter(Boolean)
						.join(' · '),
				),
			),
		}
	}
	const updated = d.updated ?? []
	return {
		layout: 'changes',
		title: `筛选原作插图 · ${updated.length} 张${d.failedCount ? ` · ${d.failedCount} 张未保存` : ''}`,
		rows: updated.map(({ entry, subjectNames }) =>
			row(
				labels[entry.decision],
				[
					entry.chapterId && c.chapter(entry.chapterId),
					entry.category && categories[entry.category],
					subjectNames.join('、'),
					entry.note,
				]
					.filter(Boolean)
					.join(' · '),
			),
		),
	}
}

function readBible(d: BibleReadDetails, c: Context): View {
	const rows: Row[] = []
	if (d.outline) {
		const { skeleton, digest } = d.outline
		if (skeleton) {
			rows.push(
				row(
					d.collection === 'outline' ? '概述' : '分卷大纲',
					skeleton.overview,
				),
			)
			for (const chapter of skeleton.chapters)
				rows.push(row(c.chapter(chapter.chapterId), chapter.progress))
		}
		if (digest) rows.push(row('分卷摘要', digest.summary))
		if (d.collection === 'outline' && skeleton)
			return {
				layout: 'outline',
				title: `查看分卷大纲 · ${skeleton.chapters.length} 章`,
				rows,
			}
	}
	const entries = d.entries ?? []
	const single = entries.length === 1 && d.collection !== 'all' && d.total === 1
	for (const item of entries) {
		const entry = item.entry as BibleEntryByCollection[BibleCollectionName]
		const name = entryDisplayLabel(item.collection, entry, {
			chapterLabel: c.chapter,
		})
		if (item.collection === 'character' && single) {
			const character = entry as BibleEntryByCollection['character']
			rows.push(
				row('角色', name),
				row('来源', SCOPE_LEVEL_LABELS[item.provenance]),
			)
			if (character.aliases.length)
				rows.push(row('别名', character.aliases.join('、')))
			if (character.identity) rows.push(row('身份', character.identity))
			if (character.personality) rows.push(row('性格', character.personality))
			if (character.speech) rows.push(row('说话方式', character.speech))
			if (character.appearance?.description)
				rows.push(row('外貌', character.appearance.description))
			for (const costume of character.costumes ?? [])
				rows.push(row('造型', costume.description))
			for (const expression of character.expressions ?? [])
				rows.push(row('表情', expression.description))
			continue
		}
		const summary = entrySummaryText(item.collection, entry)
		rows.push(
			row(
				`${COLLECTION_LABELS[item.collection]} · ${name}`,
				[SCOPE_LEVEL_LABELS[item.provenance], name !== summary && summary]
					.filter(Boolean)
					.join(' · '),
			),
		)
	}
	return {
		layout: single || d.collection === 'outline' ? 'fields' : 'list',
		title: `查看${COLLECTION_LABELS[d.collection]}${d.hasMore ? ' · 还有下页' : ''}`,
		rows,
	}
}

type Assets = {
	action:
		| 'list'
		| 'search'
		| 'look'
		| 'originals'
		| 'list_candidates'
		| 'list_styles'
	originals?: OriginalPicture[]
	styles?: CrewStyleSummary[]
	assets: AssetRecord[]
	candidates?: AssetCandidate[]
	registryMatches: {
		id: string
		type: AssetRecord['kind']
		status: AssetRecord['status']
		provenance: AssetRecord['scopeLevel']
	}[]
}

function assets(d: Assets, c: Context): View {
	if (d.action === 'list_styles') {
		const rows = (d.styles ?? []).map((style) => ({
			...row(style.name, `${style.status} · ${style.confirmed} 张已确认样本`),
			...(style.thumbnailKey && /^[a-f0-9]{64}$/.test(style.thumbnailKey)
				? { cachePath: `production/${style.thumbnailKey}.webp` }
				: {}),
		}))
		return {
			layout: rows.some((r) => r.cachePath) ? 'media' : 'list',
			title: `查看画风库 · ${rows.length} 种`,
			rows,
		}
	}
	if (d.action === 'list_candidates') {
		const rows = (d.candidates ?? []).map((candidate, i) => {
			const result = row(
				`候选图 ${i + 1} · ${c.asset(candidate.assetId)}`,
				candidate.inspectionSummary ?? '待核对',
			)
			c.image?.(result, candidate)
			return result
		})
		return {
			layout: rows.length ? 'media' : 'list',
			title: `画过的候选图 · ${rows.length} 张`,
			rows,
		}
	}
	const originals = (d.originals ?? []).map((original) => {
		const result = row(original.id, original.chapterTitle)
		c.image?.(result, original)
		return result
	})
	if (d.action === 'originals')
		return {
			layout: originals.length ? 'media' : 'list',
			title: `查看原书插图 · ${originals.length} 张`,
			rows: originals,
		}
	const rows = d.assets.map((asset) => {
		const { metadata, kind } = asset
		const name = c.asset(asset.assetId)
		const result = row(
			`${name} · ${ASSET_KIND_LABELS[kind]}`,
			[
				ASSET_STATUS_LABELS[asset.status],
				typeof metadata.description === 'string' && metadata.description,
			]
				.filter(Boolean)
				.join(' · '),
		)
		if (asset.currentContent) c.image?.(result, asset)
		return result
	})
	const ids = new Set(d.assets.map((asset) => asset.assetId))
	for (const match of d.registryMatches) {
		if (!ids.has(match.id))
			rows.push(
				row(
					c.asset(match.id),
					[
						SCOPE_LEVEL_LABELS[match.provenance],
						ASSET_KIND_LABELS[match.type],
						ASSET_STATUS_LABELS[match.status],
					]
						.filter(Boolean)
						.join(' · '),
				),
			)
	}
	for (const candidate of d.action === 'look' ? (d.candidates ?? []) : []) {
		const result = row(`候选图 · ${c.asset(candidate.assetId)}`)
		c.image?.(result, candidate)
		rows.push(result)
	}
	rows.push(...originals)
	if (d.action === 'look')
		return { layout: 'media', title: `看图 · ${rows.length} 张`, rows }
	return {
		layout: d.assets.some((a) => a.currentContent) ? 'media' : 'list',
		title: scope(
			d.action === 'search' ? '搜索美术资产' : '查看美术资产',
			rows.length,
		),
		rows,
	}
}

function steps(items: WorkflowStep[]): Row[] {
	return items.map((step, i) => ({
		label: stepLabel(step),
		step: {
			index: i + 1,
			role: step.role,
			gate: step.enabled ? step.gate : 'disabled',
		},
	}))
}

function settingsRows(settings: ReadPlanDetails['settings']): Row[] {
	if (!settings) return []
	const adaptation = {
		faithful: '忠实还原',
		balanced: '平衡改编',
		condensed: '精简节奏',
	}
	const density = { loose: '舒缓', standard: '标准', aggressive: '紧凑' }
	const rows = [
		row(
			'改编与调度',
			`${adaptation[settings.adaptation]} · ${density[settings.density]}`,
		),
		{
			label: '语言与分辨率',
			language: settings.targetLanguage,
			value: settings.resolution,
		},
	]
	if (settings.requirements) rows.push(row('创作要求', settings.requirements))
	if (settings.accentColor) rows.push(row('主色调', settings.accentColor))
	const markCount = settings.customMarks
		? Object.keys(settings.customMarks).length
		: 0
	if (markCount) rows.push(row('自定义标注样式', `${markCount} 种`))
	return rows
}

function configuration(config: WriterConfigSnapshot) {
	const rows = [
		row(
			'替换规则',
			config.replacements.filter((r) => r.enabled !== false).length +
				' 条启用，共 ' +
				config.replacements.length +
				' 条',
		),
	]
	if (config.style) rows.push(row('文风设定', config.style))
	if (config.constraints) rows.push(row('约束说明', config.constraints))
	return rows
}

type Paint = {
	assetId: string
	assetLabel?: string
	versionId?: string
	referenceCount: number
	checkPassed: boolean
	width?: number
	height?: number
}
type Inspect = {
	assetId: string
	assetLabel?: string
	versionId?: string
	verdict: 'pass' | 'reject' | 'desensitize_proposal'
	feedback: string
	awaitingChoice?: boolean
	placeholderGenerated?: boolean
	errorMessage?: string
}
function picture(
	d: { assetId: string; versionId?: string; assetLabel?: string },
	c: Context,
) {
	const result = row(d.assetLabel ?? c.asset(d.assetId))
	const candidate = d.versionId && c.candidate(d.versionId)
	if (candidate && candidate.assetId === d.assetId) c.image?.(result, candidate)
	return result
}

// The persisted Pi envelope is untyped. Only a tool's public result fields enter
// the projection, never its arguments, text blocks or full details object.
function adapt<D>(kind: Activity['kind'], project: (d: D, c: Context) => View) {
	return (details: Record<string, unknown>, context: Context): Activity => ({
		kind,
		...project(details as D, context),
	})
}

function recoveryTargets(
	chapters: TextReplaceDetails['chapters'],
	pending: NonNullable<TextReplaceDetails['pendingMaterialization']>,
) {
	const ids = new Set(pending.chapterIds)
	return {
		chapters: chapters.filter((c) => ids.has(c.chapterId)).map((c) => c.title),
		bible: pending.bible,
	}
}

export const toolActivities = {
	// 只折叠查询。成果和重显入口已由持久化成员卡承载，不重复生成进度行。
	crew_show_card(details: Record<string, unknown>): Activity | undefined {
		if (details.action !== 'list') return
		const { title, summary, fields } = details as {
			title: string
			summary: string
			fields: { label: string; value: string }[]
		}
		return {
			kind: 'read',
			layout: 'list',
			title,
			rows: [row(summary), ...fields.map((f) => row(f.label, f.value))],
		}
	},
	craft_read: adapt('read', (d: CraftReadDetails) => ({
		outcome: 'craft',
		layout: 'list',
		title: `查阅创作方法 · ${d.title}`,
		rows: [
			labeled('方法', d.method),
			labeled('虚构示例', d.example),
			labeled('自检', d.check),
		],
	})),
	source_read: adapt('read', readSource),
	source_read_notes: adapt('read', (d: SourceReadNotesDetails) => {
		const notes = d.notes ?? []
		const start = (d.nextOffset ?? d.totalNotes ?? notes.length) - notes.length
		return {
			layout: 'source',
			title: `查看「${d.title}」批注${d.hasMore ? ' · 还有下页' : ''}`,
			rows: notes.map((text, i) => row(`批注 ${start + i + 1}`, text)),
		}
	}),
	source_search: adapt('read', (d: SourceSearchDetails, c) => ({
		layout: 'source',
		title:
			scope('搜索原文', d.hits?.length ?? 0) +
			(d.nextCursor ? ' · 还有下页' : ''),
		rows: (d.hits ?? []).map((h) =>
			row(
				`${c.chapter(h.chapterId)} · ${paragraphDisplayLabel(h.paragraphId)}`,
				h.snippet,
				h.citation,
			),
		),
	})),
	source_edit_volumes: adapt('write', (d: SourceEditVolumesDetails, c) => ({
		outcome:
			d.ok &&
			(d.action === 'reorder_chapters' || d.action === 'move_chapter') &&
			d.affectedChapterIds?.length === 0
				? 'order_unchanged'
				: undefined,
		layout: 'changes',
		title: (
			{
				rename_chapter: '重命名章节',
				move_chapter: '移动章节',
				split_chapter: '拆分章节',
				merge_chapters: '合并章节',
				exclude_chapters: '排除章节',
				skip_chapters: '不参与改编',
				rename_chapters: '统一改章名',
				reorder_chapters: '调整章节顺序',
			} as Record<string, string>
		)[d.action],
		rows: [
			row('目录调整', d.summaryText),
			...(d.affectedChapterIds ?? []).map((id) => row(c.chapter(id))),
		],
	})),
	source_screen_illustrations: adapt('write', illustrations),
	bible_read: adapt('read', readBible),
	bible_search: adapt('read', (d: BibleSearchDetails) => ({
		layout: 'list',
		title: scope('搜索设定集', d.totalMatches ?? 0),
		rows: (d.hits ?? []).map((hit) =>
			row(
				`${COLLECTION_LABELS[hit.collection]} · ${hit.label}`,
				[
					SCOPE_LEVEL_LABELS[hit.provenance],
					hit.summary !== hit.label && hit.summary,
				]
					.filter(Boolean)
					.join(' · '),
			),
		),
	})),
	bible_write: adapt('write', (d: BibleWriteDetails) => ({
		outcome: d.items?.length
			? 'bible_batch'
			: d.changed === false
				? 'bible_unchanged'
				: undefined,
		layout: 'changes',
		title:
			(d.changed === false ? '设定未变化 · ' : '写入设定 · ') +
			COLLECTION_LABELS[d.collection],
		rows: [
			row(
				d.scopeLevel ? SCOPE_LEVEL_LABELS[d.scopeLevel] : '设定集',
				d.summaryText,
			),
			...(d.items ?? []).map(
				(item, index): Row => ({
					label: `第 ${index + 1} 项`,
					value: item.errorMessage ?? (item.changed ? '已保存' : '未改动'),
					copy: !item.ok
						? 'item_failed'
						: item.changed
							? 'item_saved'
							: 'item_unchanged',
					count: index + 1,
				}),
			),
		],
	})),
	bible_resolve_conflict: adapt('write', (d: BibleResolveConflictDetails) => ({
		layout: 'changes',
		title: {
			keep_existing: '保留原设定',
			adopt_incoming: '采用新设定',
			merge: '合并设定',
		}[d.resolution],
		rows: [row(COLLECTION_LABELS[d.collection], d.summaryText)],
	})),
	script_read_chapter: adapt('read', (d: ScriptReadChapterDetails) => ({
		layout: 'list',
		title: `读取「${d.title}」剧本`,
		rows: (d.scenes ?? []).map((scene) =>
			row(
				scene.title || sceneDisplayLabel(scene.sceneId),
				[
					scene.sourceRange &&
						range(scene.sourceRange.from, scene.sourceRange.to),
					`${scene.lineCount} 行`,
					scene.warningCount > 0 && `${scene.warningCount} 项提醒`,
				]
					.filter(Boolean)
					.join(' · '),
			),
		),
	})),
	script_read_context: adapt('read', (d: ScriptReadContextDetails) => ({
		layout: 'fields',
		title: `核对「${d.title}」前后文`,
		rows: [d.previousChapter, d.nextChapter].flatMap((ch, i) =>
			ch
				? [
						row(
							`${i ? '下一章开头' : '上一章结尾'} · ${ch.title}`,
							ch.hasScript ? `${ch.lines.length} 行` : '暂无剧本',
						),
					]
				: [],
		),
	})),
	script_search: adapt('read', (d: ScriptSearchDetails, c) => ({
		layout: 'list',
		title: scope('搜索剧本', d.total),
		rows: d.hits.map((h) => row(c.chapter(h.chapterId), h.shown)),
	})),
	edit_scene: adapt('write', (d: EditSceneDetails, c) => ({
		layout: 'changes',
		title: `编辑场景 · ${d.chapterTitle ?? c.chapter(d.chapterId)}`,
		position: { chapterId: d.chapterId, sceneId: d.sceneId },
		rows: [
			row(d.sceneLabel ?? sceneDisplayLabel(d.sceneId), d.summaryText),
			...(d.warningMessages ?? []).map((w) => row('提醒', w)),
		],
	})),
	text_replace: adapt('write', (d: TextReplaceDetails) => ({
		layout: 'changes',
		title: `「${d.find}」→「${d.replace}」`,
		rows: d.errorMessage
			? [labeled('替换失败', d.errorMessage)]
			: d.find === d.replace
				? [
						{
							label: '写法相同，未改动',
							value: `匹配 ${d.hits ?? d.count} 处`,
							copy: 'same_text',
							count: d.hits ?? d.count,
						},
					]
				: d.count ||
						d.entries.length ||
						d.remembered ||
						d.pendingMaterialization
					? [
							...(d.pendingMaterialization
								? [
										{
											label: '已提交，待恢复',
											recovery: recoveryTargets(
												d.chapters,
												d.pendingMaterialization,
											),
											copy: 'pending_files' as const,
											count: d.pendingMaterialization.fileCount,
										},
									]
								: []),
							...d.chapters.map(
								(c): Row => ({
									label: c.title,
									value: `${c.count} 处`,
									copy: 'matches',
									count: c.count,
								}),
							),
							...d.entries.map((e) => row(e.name, e.collection)),
							...(d.publicationWarnings?.map((w) =>
								labeled('游玩仍为旧版', w),
							) ?? []),
							...(d.remembered && !d.pendingMaterialization?.bible
								? [labeled('已记入术语表', `${d.find} → ${d.replace}`)]
								: []),
						]
					: [labeled('没有找到', d.find)],
	})),
	review_submit: adapt('write', (d: ReviewSubmitDetails) => ({
		layout: 'report',
		title: d.record?.verdict === 'pass' ? '审稿通过' : '审稿需修改',
		rows: d.record
			? [
					row(d.record.chapterTitle, `${d.record.issues.length} 项问题`),
					row('审稿结论', d.record.summary),
					...d.record.issues.map((issue) =>
						row(
							issue.location ?? '修改建议',
							`${issue.description} · ${issue.suggestion}`,
							issue.citation,
						),
					),
				]
			: [],
	})),
	review_return_to_writer: adapt(
		'write',
		(d: ReviewReturnToWriterDetails, c) => ({
			layout: 'report',
			title: `退回编剧 · ${d.chapterTitle ?? c.chapter(d.chapterId)}`,
			rows: [
				...(d.summary ? [row('退回原因', d.summary)] : []),
				...(d.requiredFixes ?? []).map((f) =>
					row(f.location ?? '修改要求', `${f.issue} · ${f.guidance}`),
				),
			],
		}),
	),
	assets_read: adapt('read', assets),
	art_direct: adapt(
		'write',
		(
			d: {
				chapterId: string
				summary?: string
				errorMessage?: string
				sceneId: string
				directivesApplied: number
				sceneUpdated: boolean
				/** 旧会话里一次只有一场，直接写在外层。 */
				scenes?: {
					sceneId: string
					directivesApplied: number
					sceneUpdated: boolean
					errorMessage?: string
				}[]
				plannedAssetIds: string[]
				mergedExpressions: Record<string, string>
			},
			c,
		) => ({
			layout: 'changes',
			title: `编排分镜 · ${c.chapter(d.chapterId)}`,
			outcome: 'staging',
			rows: [
				...(d.summary ? [labeled('演出重点', d.summary)] : []),
				...(d.scenes ?? [d]).map(
					(s): Row => ({
						label: sceneDisplayLabel(s.sceneId),
						copy: s.errorMessage
							? 'scene_failed'
							: s.sceneUpdated
								? 'scene_changed'
								: 'scene_unchanged',
						count: s.directivesApplied,
						value:
							s.errorMessage ??
							(!s.sceneUpdated
								? '场景未变化'
								: s.directivesApplied
									? `已应用 ${s.directivesApplied} 条调度`
									: '场景已更新'),
					}),
				),
				...d.plannedAssetIds.map((id) => labeled('待绘制', c.asset(id))),
				...Object.entries(d.mergedExpressions).map(([from, to]) =>
					labeled('同义表情合并', `${c.asset(from)} → ${c.asset(to)}`),
				),
			],
		}),
	),
	assets_adopt: adapt('write', (d: AssetsAdoptDetails, c) => ({
		layout: 'media',
		title: d.errorMessage ?? d.summary ?? `候选图 · ${c.asset(d.assetId)}`,
		// Older results recorded discards explicitly, but a version alone did not
		// distinguish a new adoption from a candidate that was already in use.
		outcome: d.errorMessage
			? 'adoption_failed'
			: d.outcome === 'unchanged'
				? (d.unchangedReason ?? 'unchanged')
				: (d.outcome ??
					('discarded' in d && d.discarded === true
						? 'discarded'
						: 'candidate')),
		publication: d.publication && {
			updated: d.publication.updated,
			affected: d.publication.affected,
		},
		rows: [
			picture(d, c),
			...(d.staleAssetIds ?? []).map((id) =>
				labeled('照旧图画的', c.asset(id)),
			),
			...(d.publication?.missingRefs ?? []).map((id) =>
				labeled('缺少画面', c.asset(id)),
			),
		],
	})),
	art_paint: adapt('write', (d: Paint, c) => ({
		layout: 'media',
		title: d.checkPassed ? '候选图通过技术校验' : '候选图未通过技术校验',
		rows: [
			picture(d, c),
			row('参考图', `${d.referenceCount} 张`),
			...(d.width && d.height
				? [row('画布尺寸', `${d.width} × ${d.height}`)]
				: []),
		],
	})),
	art_inspect: adapt('write', (d: Inspect, c) => ({
		outcome: d.errorMessage ? 'inspection_failed' : undefined,
		layout: 'report',
		title:
			d.errorMessage ??
			(d.awaitingChoice
				? '等待选择候选图'
				: d.placeholderGenerated
					? '已生成占位图'
					: {
							pass: '画面验收通过',
							reject: '画面验收退回',
							desensitize_proposal: '待确认画面调整',
						}[d.verdict]),
		rows: d.errorMessage
			? [picture(d, c)]
			: [picture(d, c), row('验收意见', d.feedback)],
	})),
	workflow_read_plan: adapt('read', (d: ReadPlanDetails, c) => ({
		layout: 'steps',
		title: `查看制作流程 · ${d.chapterId ? c.chapter(d.chapterId) : '本作'}`,
		rows: [
			...(d.workStatus
				? [row('作品状态', WORK_STATUS_LABELS[d.workStatus])]
				: []),
			...steps(d.steps),
			...settingsRows(d.settings),
		],
	})),
	workflow_update_plan: adapt('write', (d: UpdatePlanDetails) => ({
		layout: 'steps',
		title: `更新制作流程 · ${d.scopeLabel}`,
		rows: steps(d.plan?.steps ?? []),
	})),
	workflow_update_work_settings: adapt(
		'write',
		(d: UpdateWorkSettingsDetails) => ({
			layout: 'changes',
			title: '更新作品设置',
			rows: [
				...(d.changedFields.length
					? [row('已修改', d.changedFields.join('、'))]
					: []),
				...settingsRows(d.settings),
			],
		}),
	),
	workflow_control: adapt('write', (d: WorkflowControlDetails) => ({
		outcome:
			d.action === 'resume' && d.progress ? 'waiting_confirmation' : undefined,
		layout: 'changes',
		title: {
			pause: '已暂停制作',
			resume: d.progress ? '等待创作者确认' : '已恢复制作',
			set_priority: '已调整队列优先级',
			approve: '已替你确认',
			return: '已替你退回',
			stop_after: '做完这章停下',
			cancel_stop_after: '做完这章不再停',
		}[d.action],
		rows: [
			...(d.card ? [row('卡片', d.card)] : []),
			...(d.work
				? [
						row(
							d.work.title,
							d.progress?.summary ?? WORK_STATUS_LABELS[d.work.status],
						),
					]
				: []),
			...(d.priority !== undefined ? [row('优先级', String(d.priority))] : []),
			...(d.reason ? [row('原因', d.reason)] : []),
		],
	})),
	workflow_dispatch: adapt('write', (d: WorkflowDispatchDetails) => ({
		layout: 'changes',
		title: d.title,
		rows: [
			row(d.mode === 'executed' ? '执行结果' : '确认内容', d.summary),
			...d.fields.map((f) => row(f.label, f.value)),
		],
	})),
	rules_list: adapt('read', (d: { rules: RoleRuleRecord[] }, c) => ({
		layout: 'list',
		title: scope('查看长期规则', d.rules.length),
		rows: d.rules.map((r) =>
			row(
				[
					role(r.role),
					r.scopeChapterId && c.chapter(r.scopeChapterId),
					r.enabled ? '启用' : '停用',
				]
					.filter(Boolean)
					.join(' · '),
				r.text,
			),
		),
	})),
	rules_write: adapt(
		'write',
		(d: {
			action: 'add' | 'update' | 'toggle' | 'remove'
			enabled?: boolean
			targetRole: RuleRole
			summaryText: string
		}) => ({
			layout: 'changes',
			outcome: 'rule_proposal',
			title: {
				add: '提议新增规则',
				update: '提议修改规则',
				toggle: d.enabled ? '提议启用规则' : '提议停用规则',
				remove: '提议移除规则',
			}[d.action],
			rows: [row(role(d.targetRole), d.summaryText)],
		}),
	),
	writer_config_read: adapt('read', (d: { config: WriterConfigSnapshot }) => ({
		layout: 'fields',
		title: '查看编剧配置',
		rows: configuration(d.config),
	})),
	writer_config_write: adapt(
		'write',
		(d: { config: WriterConfigSnapshot; changedFields: string[] }) => ({
			layout: 'changes',
			title: '更新编剧配置',
			rows: [
				...(d.changedFields.length
					? [row('已修改', d.changedFields.join('、'))]
					: []),
				...configuration(d.config),
			],
		}),
	),
	crew_delegate: adapt('read', (d: { children: ChildInfo[] }) => ({
		layout: 'report',
		title: scope('子助手核对', d.children.length),
		rows: d.children.map(({ summary, error, coverage }) =>
			row(
				summary,
				error ??
					(coverage
						? `实读 ${coverage.read} / ${coverage.total ?? '未知'} 段 · ${coverage.complete ? '已读完' : '未读完'}`
						: '已返回结论'),
			),
		),
	})),
	crew_sync_report: adapt(
		'sync',
		(d: {
			actorRole: CrewRole
			focusLabel?: string
			summary: string
			changedTargets: string[]
		}) => ({
			layout: 'fields',
			title: `${roleDisplayName(d.actorRole)}已同步进展`,
			rows: [
				row(d.focusLabel ?? '进展', d.summary),
				row('涉及对象', `${d.changedTargets.length} 项`),
			],
		}),
	),
	crew_propose_downstream: adapt(
		'write',
		(d: {
			title: string
			summary: string
			proposal: ProposalRecord
			fields: { label: string; value: string }[]
		}) => ({
			layout: 'changes',
			title: d.title,
			rows: [
				row('返工提议', d.summary),
				...d.fields.map((f) => row(f.label, f.value)),
			],
		}),
	),
} satisfies Record<ToolName, Projection>

export function toolActivity(
	project: DomainProject,
	workId: string,
	name: string,
	details: Record<string, unknown>,
	resolve: (text: string) => string,
	image?: Context['image'],
): Activity | undefined {
	if (!Object.hasOwn(toolActivities, name)) return
	const view = toolActivities[name as keyof typeof toolActivities](details, {
		chapter: (id) => chapterDisplayLabel(project, workId, id),
		asset: (id) => workAssetLabel(project, workId, id),
		candidate: (id) => getAssetCandidate(project, id),
		image,
	})
	if (!view) return
	if (name === 'source_screen_illustrations' && details.action === 'list')
		view.kind = 'read'
	view.cardKind =
		name === 'crew_sync_report'
			? 'sync_notice'
			: name === 'review_submit' ||
					name === 'review_return_to_writer' ||
					name === 'art_inspect'
				? 'review'
				: name === 'art_paint'
					? 'asset_preview'
					: 'tool_result'
	const proposalId =
		details.proposalId ??
		(details.proposal as ProposalRecord | undefined)?.proposalId
	if (typeof proposalId === 'string') {
		const proposal = project.store.getProposal(proposalId)
		if (proposal?.workId === workId) {
			view.proposalId = proposalId
			view.rows.push({
				label: '审批状态',
				value: verdict[proposal.status],
				copy: 'approval',
			})
		}
	}
	const clean = (value: string) =>
		resolve(sanitizeCardText(value)).replace(
			/(?:\b(?:Bearer\s+\S+|sk-[\w-]+)|(?:[A-Za-z]:[\\/]|\/(?:home|tmp|Users|var|private)\/|(?:volumes|attachments|candidates|assets|production|crew)\/)[^\s，。；」]+)/giu,
			'…',
		)
	view.title = clean(view.title)
	for (const item of view.rows) {
		item.label = clean(item.label)
		if (item.value) item.value = clean(item.value)
		if (item.language) item.language = clean(item.language)
		if (item.recovery)
			item.recovery.chapters = item.recovery.chapters.map(clean)
	}
	return view
}

// Use only current work records for media access. Never open a path supplied
// by a model or attach today's replacement to yesterday's result.
export function activityImages(
	project: DomainProject,
	workId: string,
	copy: CrewHandlerContext['copyProjectImageToCache'],
) {
	const pending: Promise<void>[] = []
	const load = (row: Row, path: string) =>
		pending.push(
			copy(project, path).then((cached) => {
				if (cached) row.cachePath = cached
			}),
		)
	function add(row: Row, item: Picture) {
		if ('source' in item) {
			const file = illustrationFiles(project, workId).get(
				item.source.illustrationId,
			)
			if (file) load(row, file.cachePath)
			return
		}
		const isCandidate = 'candidateId' in item
		const stored = isCandidate
			? getAssetCandidate(project, item.candidateId)
			: project.store.getAsset(workId, item.assetId)
		if (!stored || stored.workId !== workId || stored.assetId !== item.assetId)
			return
		if (
			!isCandidate &&
			'currentContent' in stored &&
			stored.currentContent?.contentId !== item.currentContent?.contentId
		)
			return
		load(row, stored.filePath)
	}
	return { add, load: () => Promise.all(pending) }
}
