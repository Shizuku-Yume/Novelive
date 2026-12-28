import type { VolumeSkeleton } from '@novelive/format/model'
import type { CommandOutput } from '../../contract'
import { setupPictures } from '../../contract/import'
import { listAssetCandidates, primaryStyle } from '../assets'
import { biblePage } from '../bible'
import { initialOutfits } from '../gates'
import { outlineRevision } from '../outline'
import {
	type AssetRecord,
	type DomainProject,
	DomainProjectError,
	privateSample,
} from '../project'
import { evaluateWorkflowPlan } from '../settings'
import {
	chapterPictureDemand,
	effectivePictureIds,
	indexedPictures,
	needsPainting,
	picturePrompt,
	resumablePicture,
} from './picture-demand'
import {
	chapterEstimate,
	originalPictureRange,
	plannedTotal,
} from './picture-range'

type Forecast = CommandOutput<'crew.pictureForecast'>

// 旧工程保持只读，打开期间只扫一次原文，避免每次用量更新都重新解析。
const legacy = new WeakMap<DomainProject, Map<string, Forecast['initial']>>()
function legacyRange(project: DomainProject, workId: string) {
	let cache = legacy.get(project)
	if (!cache) {
		cache = new Map()
		legacy.set(project, cache)
	}
	let range = cache.get(workId)
	if (!range) {
		range = originalPictureRange(project.database, workId)
		cache.set(workId, range)
	}
	return range
}

interface ChapterPlans {
	enabled: string[]
	unplanned: string[]
	directed: boolean
	setup: boolean
	inspect: boolean
}

function chapterPlans(
	project: DomainProject,
	workId: string,
	volumeId: string,
	finishing?: string,
): ChapterPlans {
	const { stepMap } = evaluateWorkflowPlan(project, { workId, volumeId })
	const byVolume = new Map([[volumeId, stepMap]])
	let directed = true
	const enabled: string[] = []
	const unplanned: string[] = []
	const rows = project.database
		.prepare(`SELECT c.chapter_id,c.volume_id,c.seq,c.published,p.scope_id,s.status,
		EXISTS(SELECT 1 FROM chapter_asset_ref r WHERE r.work_id=c.work_id
			AND r.chapter_id=c.chapter_id AND r.chapter_revision=c.revision) planned
		FROM chapter c LEFT JOIN workflow_plan p ON p.work_id=c.work_id
			AND p.scope_kind='chapter' AND p.scope_id=c.chapter_id
		LEFT JOIN workflow_step_state s ON s.work_id=c.work_id AND s.scope_id=c.chapter_id AND s.step_id='chapter_direct'
		WHERE c.work_id=? AND c.participates_in_adaptation=1`)
		.all(workId)
	for (const row of rows) {
		const chapterId = String(row.chapter_id)
		const volume = String(row.volume_id)
		// 同卷无专属计划的章节只解析一次。局部开关可以覆盖全作的任一方向。
		let steps = byVolume.get(volume)
		if (row.scope_id || !steps) {
			steps = evaluateWorkflowPlan(project, {
				workId,
				volumeId: volume,
				...(row.scope_id ? { chapterId, chapterSeq: Number(row.seq) } : {}),
			}).stepMap
			if (!row.scope_id) byVolume.set(volume, steps)
		}
		const complete =
			row.published || row.status === 'completed' || chapterId === finishing
		if (steps.chapter_direct.enabled && !complete) directed = false
		if (!steps.chapter_paint.enabled) continue
		enabled.push(chapterId)
		if (!row.planned && !complete) unplanned.push(chapterId)
	}
	return {
		enabled,
		unplanned,
		directed,
		setup: rows.length > 0 && stepMap.first_chapter_visual.enabled,
		inspect: stepMap.chapter_inspect.enabled,
	}
}

interface OutlineBasis {
	characters: string[]
	locations: string[]
	actions?: Record<string, number>
	revision: number
}

// 只在目录确认时读取全书设定和大纲，保存去重用的编号和已知动作数，不保存正文。
function outlineBasis(
	project: DomainProject,
	workId: string,
	skeleton?: VolumeSkeleton,
): OutlineBasis {
	const characters: string[] = []
	const locations: string[] = []
	for (const domain of ['character', 'location'] as const) {
		let cursor: string | null = null
		do {
			const page = biblePage(project, {
				workId,
				domain,
				...(cursor ? { cursor } : {}),
			})
			for (const person of page.resolved.character)
				if (person.major) characters.push(person.id)
			for (const place of page.resolved.location) locations.push(place.id)
			cursor = page.nextCursor
		} while (cursor)
	}
	const basis: OutlineBasis = {
		characters,
		locations,
		revision: outlineRevision(project, workId),
	}
	for (const chapter of skeleton?.chapters ?? []) {
		if (chapter.actionScenes === undefined) continue
		basis.actions ??= {}
		basis.actions[chapter.chapterId] = chapter.actionScenes
	}
	return basis
}

function currentTotal(
	project: DomainProject,
	workId: string,
	{ enabled, unplanned, setup, inspect }: ChapterPlans,
	assets: Map<string, AssetRecord>,
	used: Set<string>,
	stage?: 'outline' | 'direction',
	basis?: OutlineBasis,
) {
	const db = project.database
	// 每次实际返回只在用量账中出现一次。候选退稿、同一素材重画都不冲减。
	const drawn = Number(
		db
			.prepare(`SELECT coalesce(sum(image_count),0) n FROM usage
		WHERE work_id=? AND kind='image' AND settled=1`)
			.get(workId)?.n,
	)
	// 同一素材可能既是首章造型，也是另一章的底图。先合并任务，再估算新增请求。
	const all = [...assets.values()]
	const primary = primaryStyle(project, workId, all)
	const style = setup ? primary : undefined
	const looks = setup
		? initialOutfits(
				project,
				workId,
				all.filter((a) => a.kind === 'character'),
			)
		: undefined
	const unknownSetup =
		!stage &&
		setup &&
		!style &&
		!looks?.outfits.length &&
		!looks?.missing.length
	// 占位让成片先播，不会自动重派。只有当前分镜仍需、失败事项仍可处理的图才预留补画。
	const chapters = new Set(enabled)
	const repairs = new Set<string>()
	if (used.size) {
		const failures = db.prepare(`SELECT a.asset_id,i.chapter_id FROM crew_item i
			JOIN asset_attempt a ON a.work_id=i.work_id AND a.attempt_id=i.failed_attempt_id AND a.item_id=i.item_id
			JOIN asset s ON s.work_id=a.work_id AND s.asset_id=a.asset_id
			WHERE i.work_id=? AND i.source_kind='asset_failure' AND i.status='open'
			AND s.status='placeholder' AND s.revision=json_extract(i.target_ref,'$.revision')
			AND NOT EXISTS(SELECT 1 FROM asset_resolution r WHERE r.failed_attempt_id=a.attempt_id)`)
		for (const row of failures.iterate(workId)) {
			const id = String(row.asset_id)
			if (chapters.has(String(row.chapter_id)) && used.has(id)) repairs.add(id)
		}
	}
	const { selected, reasons } = chapterPictureDemand(
		project,
		workId,
		chapters,
		assets,
		used,
		(asset) => needsPainting(asset) || repairs.has(asset.assetId),
	)
	const outfits = new Set<string>()
	for (const asset of looks?.outfits ?? []) {
		outfits.add(asset.assetId)
		if (needsPainting(asset)) selected.set(asset.assetId, asset)
	}
	if (style && needsPainting(style)) selected.set(style.assetId, style)
	let pending =
		(looks?.missing.length ?? 0) + Number(setup && !style && !unknownSetup)
	// 不逐图加载历史版本。只有当前修订有正式待选图的素材，才需要核对具体绘制要求。
	const candidates = new Set(
		db
			.prepare(`SELECT DISTINCT k.asset_id FROM asset_candidate k
		JOIN asset a USING(work_id,asset_id) WHERE k.work_id=? AND k.target_revision=a.revision
		AND k.state='pending' AND NOT ${privateSample}`)
			.all(workId)
			.map((r) => String(r.asset_id)),
	)
	for (const asset of selected.values()) {
		const { assetId, baseAssetId, metadata } = asset
		// 素材池先画底图。旧底图的候选到真正派单时已不能接续。
		if (
			!repairs.has(assetId) &&
			!(baseAssetId && selected.has(baseAssetId)) &&
			candidates.has(assetId)
		) {
			const versions = listAssetCandidates(project, workId, assetId)
			// 定调门禁可直接采用已验收的候选，章节绘制则只能恢复同一要求下未验收的图。
			if (asset === style || outfits.has(assetId)) {
				if (
					versions.some(
						(v) =>
							v.state === 'pending' &&
							v.targetRevision === asset.revision &&
							(asset !== style || !inspect || v.inspectionSummary) &&
							(asset === style ||
								v.styleRef?.contentId === primary?.currentContent?.contentId),
					)
				)
					continue
			} else if (
				resumablePicture(
					project,
					asset,
					versions,
					primary?.currentContent?.contentId,
					baseAssetId
						? assets.get(baseAssetId)?.currentContent?.contentId
						: undefined,
					{
						metadata,
						promptSummary: picturePrompt(asset, reasons.get(assetId)),
					},
				)
			)
				continue
		}
		pending++
	}
	const remaining =
		unplanned.length && stage !== 'direction' ? basis : undefined
	let estimated = unknownSetup ? setupPictures.min : 0
	if (unplanned.length && stage !== 'direction') {
		const { source, motion } = chapterEstimate(
			project,
			workId,
			unplanned,
			remaining,
		)
		if (remaining) {
			const people = new Set(remaining.characters)
			const places = new Set(remaining.locations)
			for (const asset of all) {
				if (
					!selected.has(asset.assetId) &&
					!(asset.status === 'drawn' && asset.currentContent)
				)
					continue
				if (asset.kind === 'expression')
					people.delete(
						String(asset.metadata.characterId ?? asset.assetId.split('/')[0]),
					)
				if (asset.kind === 'location')
					places.delete(
						String(asset.metadata.locationId ?? asset.assetId.split('/')[0]),
					)
			}
			estimated += source.outline(
				unplanned.length,
				people.size,
				places.size,
				motion,
			)
		} else {
			estimated += source.range(unplanned.length).min - setupPictures.min
		}
	}
	return plannedTotal(drawn, pending, estimated)
}

// 只由交付事件写入，不在看板查询时推断历史。整书最后一章交付前，
// 其他章可能只有部分场次登记了图，不能凭已有引用认定分镜全部完成。
export function savePictureForecast(
	project: DomainProject,
	workId: string,
	stage: 'outline' | 'direction',
	delivery?: VolumeSkeleton | string,
	signal?: AbortSignal,
) {
	const work = project.store.getWork(workId)
	if (!work) throw new DomainProjectError('not_found', '找不到作品。')
	const key = stage === 'outline' ? 'outlinePictures' : 'directionPictures'
	if (work.metadata[key]) return
	const plans = chapterPlans(
		project,
		workId,
		work.volumeId,
		typeof delivery === 'string' ? delivery : undefined,
	)
	if (stage === 'direction' && !plans.directed) return
	const basis =
		stage === 'outline' && plans.unplanned.length
			? outlineBasis(
					project,
					workId,
					typeof delivery === 'object' ? delivery : undefined,
				)
			: undefined
	const assets = pictureAssets(project, workId)
	function record(used: Set<string>) {
		const snapshot = currentTotal(
			project,
			workId,
			plans,
			assets,
			used,
			stage,
			basis,
		)
		project.database
			.prepare(
				'UPDATE work SET metadata_json=json_patch(metadata_json,?) WHERE work_id=? AND json_type(metadata_json,?) IS NULL',
			)
			.run(
				JSON.stringify({ [key]: snapshot, outlinePictureBasis: basis }),
				workId,
				`$.${key}`,
			)
	}
	if (stage === 'direction')
		return effectivePictureIds(project, workId, plans.enabled, assets).then(
			({ used }) => {
				signal?.throwIfAborted()
				record(used)
			},
		)
	record(
		new Set(
			indexedPictures(project, workId, plans.enabled).map((row) =>
				String(row.asset_id),
			),
		),
	)
}

function pictureAssets(project: DomainProject, workId: string) {
	return new Map(
		project.store.listAssets(workId).map((asset) => [asset.assetId, asset]),
	)
}

export async function pictureForecast(
	project: DomainProject,
	workId: string,
): Promise<Forecast> {
	const work = project.store.getWork(workId)
	if (!work) throw new DomainProjectError('not_found', '找不到作品。')
	const { initialPictures, initialDrawn, outlinePictures, directionPictures } =
		work.metadata
	const initial =
		(initialPictures as Forecast['initial'] | undefined) ??
		legacyRange(project, workId)
	const plans = chapterPlans(project, workId, work.volumeId)
	const assets = pictureAssets(project, workId)
	const { used, recovered } = await effectivePictureIds(
		project,
		workId,
		plans.enabled,
		assets,
	)
	if (recovered.size)
		plans.unplanned = plans.unplanned.filter((id) => !recovered.has(id))
	const current = currentTotal(
		project,
		workId,
		plans,
		assets,
		used,
		outlinePictures ? 'outline' : undefined,
		work.metadata.outlinePictureBasis as OutlineBasis | undefined,
	)
	return {
		...current,
		initial,
		...(typeof initialDrawn === 'number' ? { initialDrawn } : {}),
		...(outlinePictures
			? { outline: outlinePictures as NonNullable<Forecast['outline']> }
			: {}),
		...(directionPictures
			? { direction: directionPictures as NonNullable<Forecast['direction']> }
			: {}),
		overrun:
			current.drawn >= initial.max + Math.max(3, Math.ceil(initial.max / 5)),
	}
}
