import {
	type ChapterRef,
	type Character,
	projectFiles,
} from '@novelive/format/model'
import { compileEditorScript, ScriptEditError } from '@novelive/format/script'
import { type AssetCandidate, resolveInheritedAssetRegistry } from '../assets'
import { biblePage, eventOnlyLook } from '../bible'
import { outfitOwner } from '../gates'
import {
	type AssetRecord,
	chapterSceneCount,
	type DomainProject,
} from '../project'
import { referencedChapters } from '../publication'
import { besideChain, DomainScriptError, readChapterScripts } from '../script'

/** 已确认的重画按冻结清单执行，采用过新图的要求不再生效。 */
function repaintRequests(
	project: DomainProject,
	workId: string,
	chapters: ReadonlySet<string>,
	assets: Map<string, AssetRecord>,
) {
	const rows = project.database
		.prepare(
			`SELECT r.value asset_id,t.target_id,json_extract(b.preview,'$.reason') reason,
				json_type(f.value,'$.repaintIds') scoped
			FROM rework_batch b JOIN json_each(b.preview,'$.frozenTargets') f
			JOIN rework_target t ON t.batch_id=b.batch_id AND t.target_id=json_extract(f.value,'$.targetId')
			JOIN json_each(coalesce(json_extract(f.value,'$.repaintIds'),json_extract(b.preview,'$.repaintIds'))) r
			WHERE b.work_id=? AND b.kind='repaint' AND t.status IN ('queued','running','success') AND NOT EXISTS (
				SELECT 1 FROM asset_candidate c WHERE c.work_id=b.work_id AND c.asset_id=r.value
				AND c.state='adopted' AND c.created_at>b.created_at
			) ORDER BY b.created_at`,
		)
		.all(workId)
	const requested = new Set<string>()
	const reasons = new Map<string, string>()
	for (const row of rows) {
		const id = String(row.asset_id)
		// 共享图在别章先画也要遵守要求，但只有目标章能凭委托额外派单。
		reasons.set(id, String(row.reason))
		if (
			chapters.has(String(row.target_id)) &&
			(row.scoped || assets.get(id)?.metadata.chapterId === row.target_id)
		)
			requested.add(id)
	}
	return { requested, reasons }
}

async function pictureCatalog(
	project: DomainProject,
	workId: string,
	volumeId: string,
	assets: Map<string, AssetRecord>,
) {
	const [{ registry }, work] = await Promise.all([
		resolveInheritedAssetRegistry(project, { level: 'work', volumeId, workId }),
		project.read(projectFiles.work(volumeId, workId)),
	])
	const entries = new Map(registry.entries.map((entry) => [entry.id, entry]))
	for (const [id, asset] of assets) {
		if (
			entries.has(id) ||
			asset.kind === 'style' ||
			asset.kind === 'illustration'
		)
			continue
		entries.set(id, {
			id,
			type: asset.kind,
			path: asset.filePath,
			status: 'pending',
			aliases: [],
		})
	}
	return {
		entries: Array.from(entries.values()),
		customMarks: Object.keys(work.settings.customMarks),
	}
}

async function resolvePictures(
	project: DomainProject,
	ref: ChapterRef,
	used: Set<string>,
	catalog: (volumeId: string) => ReturnType<typeof pictureCatalog>,
) {
	const scripts = await readChapterScripts(project, ref).catch((error) => {
		if (
			!used.size &&
			error instanceof DomainScriptError &&
			(error.code === 'chapter_not_found' || error.code === 'scene_not_found')
		)
			return undefined
		throw error
	})
	if (!scripts?.scenes.length) return
	const { entries, customMarks } = await catalog(ref.volumeId)
	const speakers = new Set<string>()
	for (const { parsed } of scripts.scenes)
		for (const scene of parsed)
			for (const line of scene.lines)
				if (line.type === 'text' && line.speaker) speakers.add(line.speaker)
	const compiled = compileEditorScript(
		scripts.scenes.map(({ sceneId, source }) => ({ sceneId, nvs: source })),
		{
			assets: entries,
			speakers,
			customMarks,
			paragraphIds: scripts.chapter.paragraphIds,
			playback: true,
		},
	)
	used.clear()
	for (const scene of compiled)
		for (const beat of scene.beats)
			for (const action of beat.actions)
				for (const asset of action.assets) used.add(asset.id)
}

// 目录确认在同步事务内，只读取当时已经登记的分镜。现场和整书分镜交付则按现稿解析。
export function indexedPictures(
	project: DomainProject,
	workId: string,
	chapters: readonly string[],
	recover = false,
) {
	return project.database
		.prepare(`SELECT c.chapter_id,c.volume_id,c.revision,r.asset_id,r.usage,
		NOT EXISTS(SELECT 1 FROM chapter_publication p
		WHERE p.publication_id=c.publication_id AND p.chapter_revision=c.revision) unconfirmed
		FROM chapter c LEFT JOIN chapter_asset_ref r ON r.work_id=c.work_id AND r.chapter_id=c.chapter_id AND r.chapter_revision=c.revision
		WHERE c.work_id=? AND c.chapter_id IN (SELECT value FROM json_each(?))
		AND (r.asset_id IS NOT NULL OR ?)`)
		.all(workId, JSON.stringify(chapters), Number(recover))
}

async function chapterPictures(
	project: DomainProject,
	workId: string,
	chapters: readonly string[],
	assets: Map<string, AssetRecord>,
	dispatch = false,
) {
	const recovered = new Set<string>()
	const groups = new Map<
		string,
		{
			ref: ChapterRef
			revision: number
			ids: Set<string>
			resolve: boolean
			portrait: boolean
		}
	>()
	// 老稿可能只引用别章登记的素材。没有可供分镜使用的图时，不读全书的章节文件。
	let recover = false
	for (const asset of assets.values()) {
		if (asset.kind === 'style' || asset.kind === 'illustration') continue
		if (
			asset.metadata.planned ||
			asset.metadata.initialVisual ||
			asset.metadata.chapterId ||
			needsPainting(asset) ||
			asset.status === 'placeholder'
		) {
			recover = true
			break
		}
	}
	for (const row of indexedPictures(project, workId, chapters, recover)) {
		const chapterId = String(row.chapter_id)
		let group = groups.get(chapterId)
		if (!group) {
			group = {
				ref: { workId, chapterId, volumeId: String(row.volume_id) },
				revision: Number(row.revision),
				ids: new Set(),
				resolve: false,
				portrait: false,
			}
			groups.set(chapterId, group)
		}
		if (row.asset_id === null) {
			group.resolve = true
			continue
		}
		const id = String(row.asset_id)
		group.ids.add(id)
		group.resolve ||=
			!assets.has(id) || (row.usage === 'face' && id.split('/').length === 2)
		// 首次发布即使失败也会把退场后的 @face 展成 @show。前场单改后，不能沿用后场的旧衣着。
		group.portrait ||= Boolean(
			row.unconfirmed && (row.usage === 'face' || row.usage === 'show'),
		)
	}
	const catalogs = new Map<string, ReturnType<typeof pictureCatalog>>()
	function catalog(volumeId: string) {
		let value = catalogs.get(volumeId)
		if (!value) {
			value = pictureCatalog(project, workId, volumeId, assets)
			catalogs.set(volumeId, value)
		}
		return value
	}
	for (const { ref, revision, ids, resolve, portrait } of groups.values()) {
		const unindexed = !ids.size
		if (unindexed && !(await chapterSceneCount(project, ref, revision)))
			continue
		if (
			resolve ||
			(portrait && (await chapterSceneCount(project, ref, revision)) > 1)
		) {
			try {
				await resolvePictures(project, ref, ids, catalog)
				if (unindexed && ids.size) recovered.add(ref.chapterId)
			} catch (error) {
				// 未完成的稿件可能还不能编译。估算只认已登记的编号，执行仍需报错。
				if (
					dispatch ||
					!(
						error instanceof ScriptEditError ||
						error instanceof DomainScriptError
					)
				)
					throw error
			}
		}
	}
	return { groups, recovered }
}

export async function effectivePictureIds(
	project: DomainProject,
	workId: string,
	chapters: readonly string[],
	assets: Map<string, AssetRecord>,
	dispatch = false,
) {
	const { groups, recovered } = await chapterPictures(
		project,
		workId,
		chapters,
		assets,
		dispatch,
	)
	const used = new Set<string>()
	for (const { ids } of groups.values()) for (const id of ids) used.add(id)
	return { used, recovered }
}

/** 已发布的修订直接按编译结果查找。单场保存后，简写、别名和跨场换装要按全章现稿解析。 */
export async function chaptersUsingPicture(
	project: DomainProject,
	workId: string,
	assetId: string,
) {
	const db = project.database
	const chapters = referencedChapters(db, workId, assetId)
	const [actor, , expression] = assetId.split('/')
	if (!expression) return chapters
	const candidates = db
		.prepare(`SELECT DISTINCT r.chapter_id FROM chapter_asset_ref r
			JOIN chapter c USING(work_id,chapter_id)
			WHERE r.work_id=? AND r.asset_id GLOB ? AND r.usage IN ('face','show')
			AND r.chapter_revision=c.revision AND NOT EXISTS (SELECT 1 FROM chapter_publication p
				WHERE p.publication_id=c.publication_id AND p.chapter_revision=c.revision)`)
		.all(workId, `${actor}/*`)
	if (!candidates.length) return chapters
	const { groups } = await besideChain(() =>
		chapterPictures(
			project,
			workId,
			candidates.map((row) => String(row.chapter_id)),
			new Map(project.store.listAssets(workId).map((a) => [a.assetId, a])),
		),
	)
	const affected = new Set(chapters)
	for (const [chapterId, { ids, revision }] of groups) {
		if (
			ids.has(assetId) &&
			project.store.getChapter(workId, chapterId)?.revision === revision
		)
			affected.add(chapterId)
		else affected.delete(chapterId)
	}
	return [...affected].sort()
}

export function needsPainting(asset: AssetRecord) {
	return (
		asset.status === 'pending' ||
		asset.status === 'stale' ||
		asset.status === 'needs_attention'
	)
}

export function chapterPictureDemand(
	project: DomainProject,
	workId: string,
	chapters: ReadonlySet<string>,
	byId: Map<string, AssetRecord>,
	used: ReadonlySet<string>,
	drawable = needsPainting,
) {
	const selected = new Map<string, AssetRecord>()
	if (!chapters.size) return { selected, reasons: new Map<string, string>() }
	const { requested, reasons } = repaintRequests(
		project,
		workId,
		chapters,
		byId,
	)
	const people = new Map<string, Character | undefined>()
	const includeWithBase = (asset: AssetRecord) => {
		if (selected.has(asset.assetId)) return
		// 首章定调后修订了设定，旧的待绘立绘不能在章节绘制时被重新派发。
		if (asset.kind === 'character' || asset.kind === 'expression') {
			const { characterId, outfitId } = outfitOwner(asset)
			if (!people.has(characterId)) {
				const { resolved } = biblePage(project, {
					workId,
					domain: 'character',
					objectId: characterId,
				})
				people.set(characterId, resolved.character[0])
			}
			const person = people.get(characterId)
			if (person && eventOnlyLook(person, outfitId)) return
		}
		selected.set(asset.assetId, asset)
		if (asset.baseAssetId) {
			const base = byId.get(asset.baseAssetId)
			if (base && drawable(base)) {
				includeWithBase(base)
			}
		}
	}

	// 导演登记的章节只是来源；当前镜头、依赖或明确委托才是绘制依据。
	for (const asset of byId.values()) {
		if (
			!drawable(asset) ||
			asset.kind === 'style' ||
			asset.kind === 'illustration'
		)
			continue
		const metaChapterId = asset.metadata.chapterId
		if (
			used.has(asset.assetId) ||
			requested.has(asset.assetId) ||
			// 自动登记的定调图由首章门禁派发；设定改过后不能靠旧登记重新派单。
			(!asset.metadata.planned &&
				!asset.metadata.initialVisual &&
				(metaChapterId === undefined ||
					(typeof metaChapterId === 'string' && chapters.has(metaChapterId))))
		) {
			includeWithBase(asset)
		}
	}
	return { selected, reasons }
}

export function picturePrompt(asset: AssetRecord, reason?: string) {
	const meta = asset.metadata
	const description =
		typeof meta.promptSummary === 'string'
			? meta.promptSummary
			: typeof meta.description === 'string'
				? meta.description
				: undefined
	return reason
		? [description, `创作者这次重画的要求（和前面冲突时以此为准）：${reason}`]
				.filter(Boolean)
				.join('\n')
		: description
}

// 只有在实际绘制也会接续同一候选时，才抵扣一次新的图像请求。候选仍须进入监修流程。
export function resumablePicture(
	project: DomainProject,
	asset: AssetRecord,
	versions: readonly AssetCandidate[],
	styleId: string | undefined,
	baseId: string | undefined,
	task: {
		promptSummary?: string
		metadata?: Record<string, unknown>
		requestedAttemptId?: string
	},
) {
	const asked = project.database.prepare(
		"SELECT 1 FROM asset_attempt WHERE work_id=? AND asset_id=? AND candidate_id=? AND json_extract(input_ref,'$.description')=?",
	)
	return versions.find(
		(c) =>
			c.state === 'pending' &&
			c.targetRevision === asset.revision &&
			c.styleRef?.contentId === styleId &&
			!c.inspectionSummary &&
			(task.metadata?.initialVisual === true ||
				(!task.requestedAttemptId &&
					(!baseId || c.baseRef?.contentId === baseId) &&
					asked.get(
						asset.workId,
						asset.assetId,
						c.candidateId,
						task.promptSummary ?? '',
					))),
	)
}
