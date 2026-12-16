import { randomUUID } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import { isDeepStrictEqual } from 'node:util'
import {
	type AssetRegistry,
	type Chapter,
	type ChapterRef,
	projectFiles,
	type WorkSettings,
} from '@novelive/format/model'
import {
	compileScript,
	formatScript,
	parseScript,
	type Scene,
} from '@novelive/format/script'
import type { Publication } from '../../contract/publication'
import { contentRefForBytes, resolveInheritedAssetRegistry } from '../assets'
import { resolveInheritedBible } from '../bible'
import {
	chapterResourceLockKey,
	commitDomainWrite,
	type DomainProject,
	DomainProjectError,
	withResourceLock,
} from '../project'
import { replaceSceneRefs, sceneRefs, type Use } from './refs'

export { referencedChapters, replaceSceneRefs, sceneRefs } from './refs'

export type FrozenChapter = {
	chapter: Chapter
	script: string
	speakers: string[]
	speakerNames: Record<string, string>
	customMarks: WorkSettings['customMarks']
}
type FrozenAsset = AssetRegistry['entries'][number] & {
	contentId: string
	revision: number
}
export function snapshot(db: DatabaseSync, workId: string, chapterId: string) {
	const row = db
		.prepare(
			`SELECT p.* FROM chapter c JOIN chapter_publication p ON p.publication_id=c.publication_id AND p.work_id=c.work_id AND p.chapter_id=c.chapter_id WHERE c.work_id=? AND c.chapter_id=? AND c.published=1`,
		)
		.get(workId, chapterId)
	if (!row) return
	const publication: Publication = {
		publicationId: String(row.publication_id),
		chapterRevision: Number(row.chapter_revision),
		published: true,
		playable: true,
		placeholderIds: JSON.parse(String(row.placeholder_ids)),
		missingRefs: [],
	}
	return {
		publication,
		scene: JSON.parse(String(row.scene_refs)) as FrozenChapter,
		assets: JSON.parse(String(row.asset_refs)) as FrozenAsset[],
	}
}
export function currentPublicationId(
	project: DomainProject,
	workId: string,
	chapterId: string,
) {
	const id = project.database
		.prepare(
			`SELECT p.publication_id FROM chapter c JOIN chapter_publication p ON p.publication_id=c.publication_id AND p.chapter_revision=c.revision AND p.work_id=c.work_id AND p.chapter_id=c.chapter_id WHERE c.work_id=? AND c.chapter_id=? AND c.published=1`,
		)
		.get(workId, chapterId)?.publication_id
	return id ? String(id) : undefined
}
function structural(scenes: Scene[]) {
	return scenes.map((scene) => ({
		source: [scene.source.from, scene.source.to],
		lines: scene.lines.map((line) =>
			line.type === 'action'
				? [line.name, line.args]
				: line.type === 'wait'
					? ['wait', line.id, line.seconds]
					: [line.kind, line.id, line.speaker],
		),
	}))
}
// A full scene draft drops each deleted sentence's cues; a line edit keeps
// them. In both cases preserve scene sources, the order and identities of the
// surviving beats, and staging other than a change of expression.
function draftStructure(scenes: Scene[], next: Scene[], dropCues = false) {
	const portraits = new Map<string, string>()
	return structural(
		scenes.map((scene, i) => {
			const kept = new Set(
				next[i].lines.flatMap((line) =>
					line.type === 'action' ? [] : [line.id],
				),
			)
			const lines: Scene['lines'] = []
			let cues: Scene['lines'] = []
			for (const line of scene.lines) {
				if (line.type === 'action') {
					cues.push(line)
					continue
				}
				const keep = kept.has(line.id)
				if (keep || !dropCues) lines.push(...cues)
				if (keep) lines.push(line)
				cues = []
			}
			lines.push(...cues)
			const normalized: Scene['lines'] = []
			for (const line of lines) {
				if (
					line.type !== 'action' ||
					(line.name !== 'show' && line.name !== 'face')
				) {
					if (
						line.type === 'action' &&
						['hide', 'costume', 'bg'].includes(line.name)
					)
						portraits.clear()
					normalized.push(line)
					continue
				}
				const look = String(line.args.asset).split('/').slice(0, -1).join('/')
				if (line.name === 'show') {
					const slot = String(line.args.slot)
					// A one-line expression edit inserts a show and restores the
					// inherited portrait on the following beat.
					if (
						portraits.get(slot) === look &&
						line.args.transition === undefined &&
						line.args.duration === undefined
					)
						continue
					portraits.set(slot, look)
				}
				normalized.push({ ...line, args: { ...line.args, asset: look } })
			}
			return { ...scene, lines: normalized }
		}),
	)
}

function hasDownstream(
	db: DatabaseSync,
	ref: ChapterRef,
	assets: FrozenAsset[],
) {
	// Check chapter work and dependent compiled IDs, including shorthand @face.
	return db
		.prepare(`SELECT 1 FROM task_execution WHERE work_id=? AND task_kind IS NOT NULL
		AND status IN ('queued','held','running','interrupted') AND (
			(json_extract(input_ref,'$.chapterId')=? AND json_extract(input_ref,'$.assetId') IS NULL)
			OR json_extract(input_ref,'$.assetId') IN (SELECT value FROM json_each(?))
		) LIMIT 1`)
		.get(ref.workId, ref.chapterId, JSON.stringify(assets.map((a) => a.id)))
}

function projection(
	project: DomainProject,
	ref: ChapterRef,
	revision: number,
	uses: Use[],
) {
	const db = project.database
	db.prepare(
		'DELETE FROM chapter_asset_ref WHERE work_id=? AND chapter_id=?',
	).run(ref.workId, ref.chapterId)
	for (const id of new Set(uses.map((u) => u.sceneId)))
		replaceSceneRefs(
			db,
			ref,
			revision,
			id,
			uses.filter((u) => u.sceneId === id),
		)
}
type Policy = 'inspect' | 'production' | 'text' | 'draft' | 'asset'
export type PublishedChapter = Publication & { publicationId: string }
type PublishResult =
	| { changed: false; publication: Publication }
	| { changed: true; publication: PublishedChapter }
export async function publishChapter(
	project: DomainProject,
	ref: ChapterRef,
	policy: Policy,
	expectedRevision?: number,
	signal?: AbortSignal,
): Promise<PublishResult> {
	const { volumeId, workId, chapterId } = ref
	return withResourceLock(
		project,
		[chapterResourceLockKey(workId, chapterId), `asset-registry:${workId}`],
		async () => {
			signal?.throwIfAborted()
			const row = project.store.getChapter(workId, chapterId)
			if (!row) throw new DomainProjectError('not_found', '找不到这一章。')
			const db = project.database
			const revision = row.revision
			const current = snapshot(db, workId, chapterId)
			const old = current?.publication
			const missing = new Set<string>()
			const unchanged = (): PublishResult => ({
				changed: false,
				publication: {
					...(old ?? {
						publicationId: null,
						published: false,
						playable: false,
						chapterRevision: revision,
						placeholderIds: [],
					}),
					missingRefs: Array.from(missing),
				},
			})
			if (expectedRevision !== undefined && expectedRevision !== revision)
				return unchanged()
			const chapter = await project.readOptional(projectFiles.chapter(ref))
			const work = await project.readOptional(
				projectFiles.work(volumeId, workId),
			)
			if (!chapter?.sceneIds.length || !work) return unchanged()
			const scope = { level: 'work', volumeId, workId } as const
			const [bible, { registry }] = await Promise.all([
				resolveInheritedBible(project, scope),
				resolveInheritedAssetRegistry(project, scope),
			])
			const customMarks = work.settings.customMarks
			const marks = Object.keys(customMarks)
			const sources = await Promise.all(
				chapter.sceneIds.map(async (id) =>
					(await project.readFile(projectFiles.scene(ref, id))).toString(
						'utf8',
					),
				),
			)
			const parsed = parseScript(sources.join('\n\n'), { customMarks: marks })
			if (
				parsed.diagnostics.some((d) => d.code.startsWith('E_')) ||
				parsed.scenes.length !== chapter.sceneIds.length
			)
				return unchanged()
			const skipped = new Set(
				db
					.prepare(`SELECT DISTINCT a.asset_id FROM asset_attempt a JOIN asset_resolution r ON r.failed_attempt_id=a.attempt_id
 WHERE a.work_id=? AND r.choice='skip' AND (a.chapter_id=? AND json_extract(a.input_ref,'$.inputChapterRevision')=? OR a.asset_id IN (SELECT asset_id FROM chapter_asset_ref WHERE work_id=? AND chapter_id=? AND required_ref=0))
 AND NOT EXISTS (SELECT 1 FROM asset x WHERE x.work_id=a.work_id AND x.asset_id=a.asset_id AND x.status='drawn')`)
					.all(workId, chapterId, revision, workId, chapterId)
					.map((x) => String(x.asset_id)),
			)
			const scenes = parsed.scenes.map((scene) => ({
				...scene,
				lines: scene.lines.filter(
					(line) =>
						!(
							line.type === 'action' &&
							line.name === 'fg' &&
							skipped.has(String(line.args.asset))
						),
				),
			}))
			const script = skipped.size ? formatScript(scenes) : sources.join('\n\n')
			let textOnly = false
			if (policy === 'text' || policy === 'draft') {
				if (
					!current ||
					!isDeepStrictEqual(chapter.sceneIds, current.scene.chapter.sceneIds)
				)
					return unchanged()
				const previous = parseScript(current.scene.script, {
					customMarks: Object.keys(current.scene.customMarks),
				})
				textOnly = isDeepStrictEqual(
					structural(scenes),
					structural(previous.scenes),
				)
				if (policy === 'text' && !textOnly) return unchanged()
				if (
					policy === 'draft' &&
					!['published', 'ready', 'needs_attention'].includes(row.status)
				)
					return unchanged()
				if (!textOnly) {
					const next = draftStructure(scenes, scenes)
					if (
						![true, false].some((drop) =>
							isDeepStrictEqual(
								next,
								draftStructure(previous.scenes, scenes, drop),
							),
						)
					)
						return unchanged()
				}
			}
			const speakerNames = Object.fromEntries(
				bible.character.map((c) => [c.id, c.name]),
			)
			const speakers = Object.keys(speakerNames)
			const compiled = compileScript(script, {
				paragraphIds: chapter.paragraphIds,
				sceneIds: chapter.sceneIds,
				assets: registry.entries,
				speakers,
				customMarks: marks,
			})
			const uses: Use[] = compiled.ok
				? compiled.scenes.flatMap((scene, i) =>
						scene.beats.flatMap((beat) =>
							beat.actions.flatMap((action) =>
								action.assets.map((a) => ({
									assetId: a.id,
									sceneId: chapter.sceneIds[i],
									usage: action.name,
									required: action.name !== 'fg',
								})),
							),
						),
					)
				: scenes.flatMap((scene, i) => sceneRefs(scene, chapter.sceneIds[i]))
			const entries = new Map(registry.entries.map((e) => [e.id, e]))
			const files = new Map<string, Uint8Array>()
			const assets: FrozenAsset[] = []
			const placeholderIds: string[] = []
			for (const assetId of new Set(uses.map((u) => u.assetId))) {
				const entry = entries.get(assetId)
				const asset = project.store.getAsset(workId, assetId)
				const marker = db
					.prepare(
						'SELECT placeholder_ref FROM asset WHERE work_id=? AND asset_id=?',
					)
					.get(workId, assetId)?.placeholder_ref
				if (
					!entry ||
					entry.status === 'pending' ||
					(asset && (!asset.currentContent || asset.status === 'stale')) ||
					!(await project.exists(entry.path))
				) {
					missing.add(assetId)
					continue
				}
				const bytes = await project.readFile(entry.path)
				const { contentId } = contentRefForBytes(entry.path, bytes)
				if (
					!bytes.length ||
					(asset?.currentContent &&
						asset.currentContent.contentId !== contentId)
				) {
					missing.add(assetId)
					continue
				}
				const placeholder = marker
					? JSON.parse(String(marker)).contentId === contentId
					: !asset && entry.status === 'placeholder'
				if (
					(entry.status === 'placeholder' ||
						entry.status === 'needs_attention') &&
					!placeholder
				) {
					missing.add(assetId)
					continue
				}
				if (placeholder) placeholderIds.push(assetId)
				const path = `volumes/${volumeId}/works/${workId}/published/${contentId}.webp`
				if (policy !== 'inspect' && !(await project.exists(path)))
					files.set(path, bytes)
				assets.push({
					...entry,
					path,
					contentId,
					revision: asset?.revision ?? 0,
				})
			}
			signal?.throwIfAborted()
			if (policy === 'inspect') return unchanged()
			if (
				!compiled.ok ||
				!compiled.scenes.some((s) => s.beats.some((b) => b.line)) ||
				missing.size
			) {
				if (policy !== 'text' && policy !== 'draft')
					project.store.runInTransaction(() => {
						projection(project, ref, revision, uses)
						project.store.updateChapterStatus(
							workId,
							chapterId,
							'needs_attention',
						)
					})
				return unchanged()
			}
			if (policy === 'draft') {
				// A redraw does not gate text that still uses the exact published
				// assets. A chapter task, changed staging or changed inputs still do.
				const frozen = textOnly && isDeepStrictEqual(assets, current?.assets)
				if (hasDownstream(db, ref, frozen ? [] : assets)) return unchanged()
			}
			const scene: FrozenChapter = {
				chapter,
				script,
				speakers,
				speakerNames,
				customMarks,
			}
			if (
				current &&
				old?.chapterRevision === revision &&
				isDeepStrictEqual(scene, current.scene) &&
				isDeepStrictEqual(assets, current.assets)
			)
				return unchanged()
			const publicationId = randomUUID()
			const publication: PublishedChapter = {
				publicationId,
				chapterRevision: revision,
				published: true,
				playable: true,
				placeholderIds,
				missingRefs: [],
			}
			return commitDomainWrite(project, {
				files,
				record(): PublishResult {
					signal?.throwIfAborted()
					const same = db
						.prepare(
							'SELECT 1 FROM chapter WHERE work_id=? AND chapter_id=? AND revision=? AND publication_id IS ? AND participates_in_adaptation=1',
						)
						.get(workId, chapterId, revision, old?.publicationId ?? null)
					if (!same)
						throw new DomainProjectError(
							'conflict',
							'章节已更新，保留当前可玩发布。',
						)
					db.prepare(
						`INSERT INTO chapter_publication(publication_id,work_id,chapter_id,chapter_revision,scene_refs,asset_refs,placeholder_ids,created_at) VALUES(?,?,?,?,?,?,?,?)`,
					).run(
						publicationId,
						workId,
						chapterId,
						revision,
						JSON.stringify(scene),
						JSON.stringify(assets),
						JSON.stringify(placeholderIds),
						Date.now(),
					)
					projection(project, ref, revision, uses)
					db.prepare(
						'UPDATE chapter SET publication_id=?,published=1,status=?,updated_at=? WHERE work_id=? AND chapter_id=?',
					).run(
						publicationId,
						placeholderIds.length ||
							db
								.prepare(
									"SELECT 1 FROM crew_item WHERE work_id=? AND chapter_id=? AND status='open' AND source_kind='asset_failure'",
								)
								.get(workId, chapterId)
							? 'needs_attention'
							: 'published',
						Date.now(),
						workId,
						chapterId,
					)
					return { changed: true, publication }
				},
			})
		},
	)
}
