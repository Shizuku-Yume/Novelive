import { randomUUID } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import { isDeepStrictEqual } from 'node:util'
import {
	type AssetRegistry,
	type Chapter,
	type ChapterRef,
	type MusicTrack,
	projectFiles,
	type WorkSettings,
} from '@novelive/format/model'
import {
	compileScript,
	formatScript,
	isAudioAction,
	parseScript,
	type Scene,
	sceneAudio,
	withExtraSpeakers,
} from '@novelive/format/script'
import type { Publication } from '../../contract/publication'
import {
	contentRefForBytes,
	generatePlaceholderWebp,
	plannedAssetName,
	resolveInheritedAssetRegistry,
	workAssetLabel,
} from '../assets'
import { resolveInheritedBible } from '../bible'
import { readMusicCatalogue, readPublishedMusic, workMusicPath } from '../music'
import {
	type ChapterStatus,
	chapterResourceLockKey,
	commitDomainWrite,
	type DomainProject,
	DomainProjectError,
	withResourceLock,
} from '../project'
import { nameplateRules, normalizeNameplates } from './nameplates'
import {
	compiledSceneRefs,
	replaceSceneRefs,
	sceneRefs,
	type Use,
} from './refs'

export { nameplateRules, normalizeNameplates } from './nameplates'
export {
	advanceSceneRefs,
	compiledSceneRefs,
	referencedChapters,
	replaceSceneRefs,
	sceneRefs,
} from './refs'

export type FrozenChapter = {
	music?: MusicTrack[]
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
export type ChapterSnapshot = {
	publication: Publication
	scene: FrozenChapter
	assets: FrozenAsset[]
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
function isStaging(line: Scene['lines'][number]) {
	return line.type === 'action' && !isAudioAction(line)
}
// 删掉带演出的句子是创作者的意思；新句子或原本带演出的句子没了演出，才算丢。
function lostStaging(scene: Scene, previous?: Scene) {
	if (!previous || scene.lines.some(isStaging)) return false
	const staged = new Map<string | undefined, boolean>()
	let cue = false
	for (const line of previous.lines) {
		if (line.type === 'action') {
			if (isStaging(line)) cue = true
			continue
		}
		staged.set(line.id, cue)
		cue = false
	}
	return (
		previous.lines.some(isStaging) &&
		scene.lines.some(
			(line) => line.type !== 'action' && staged.get(line.id) !== false,
		)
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

// 导演登记的待绘图还不在素材文件里。只给发布快照补图，不动原图、候选和绘制任务。
function pendingPictures(
	db: DatabaseSync,
	workId: string,
	registry: AssetRegistry,
	policy: Policy,
	previous?: Publication,
) {
	const entries = new Map(registry.entries.map((entry) => [entry.id, entry]))
	const pending = new Set<string>()
	if (policy !== 'production' && !previous?.placeholderIds.length)
		return { entries, pending }
	// 已经交给创作者处理的失败、审核和未决请求不能用自动占位绕过。
	const rows = db
		.prepare(`SELECT asset_id,kind,file_path FROM asset a
			WHERE work_id=? AND status='pending' AND current_content_json IS NULL
			AND kind IN ('character','expression','location','variant','cg')
			AND NOT EXISTS (SELECT 1 FROM asset_attempt t WHERE t.work_id=a.work_id
				AND t.asset_id=a.asset_id AND t.status<>'superseded')`)
		.all(workId)
	for (const row of rows) {
		const id = String(row.asset_id)
		if (policy !== 'production' && !previous?.placeholderIds.includes(id))
			continue
		const entry = entries.get(id)
		if (entry && (entry.status !== 'pending' || entry.type !== row.kind))
			continue
		if (!entry)
			entries.set(id, {
				id,
				type: row.kind as FrozenAsset['type'],
				path: String(row.file_path),
				status: 'pending',
				aliases: [],
			})
		pending.add(id)
	}
	return { entries, pending }
}

const placeholderImages = new Map<'character' | 'location', Buffer>()
async function placeholderBytes(type: FrozenAsset['type']) {
	const kind =
		type === 'character' || type === 'expression' ? 'character' : 'location'
	let bytes = placeholderImages.get(kind)
	if (!bytes) {
		bytes = await generatePlaceholderWebp(kind)
		placeholderImages.set(kind, bytes)
	}
	return bytes
}

export type PublishedChapter = Publication & { publicationId: string }

export function recordPublication(
	db: DatabaseSync,
	{ workId, chapterId }: ChapterRef,
	publication: PublishedChapter,
	scene: FrozenChapter,
	assets: FrozenAsset[],
	status?: ChapterStatus,
) {
	db.prepare(
		`INSERT INTO chapter_publication(publication_id,work_id,chapter_id,chapter_revision,scene_refs,asset_refs,placeholder_ids,created_at) VALUES(?,?,?,?,?,?,?,?)`,
	).run(
		publication.publicationId,
		workId,
		chapterId,
		publication.chapterRevision,
		JSON.stringify(scene),
		JSON.stringify(assets),
		JSON.stringify(publication.placeholderIds),
		Date.now(),
	)
	db.prepare(
		'UPDATE chapter SET publication_id=?,published=1,status=coalesce(?,status),updated_at=? WHERE work_id=? AND chapter_id=?',
	).run(
		publication.publicationId,
		status ?? null,
		Date.now(),
		workId,
		chapterId,
	)
}

type PublishResult =
	| { changed: false; publication: Publication; problem?: string }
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
		[
			chapterResourceLockKey(workId, chapterId),
			`asset-registry:${workId}`,
			`music:${workId}`,
		],
		async () => {
			signal?.throwIfAborted()
			const row = project.store.getChapter(workId, chapterId)
			if (!row) throw new DomainProjectError('not_found', '找不到这一章。')
			const db = project.database
			const revision = row.revision
			const current = snapshot(db, workId, chapterId)
			const old = current?.publication
			const missing = new Set<string>()
			const unchanged = () => ({
				changed: false as const,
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
			const source = sources.join('\n\n')
			const parsed = parseScript(source, { customMarks: marks })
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
			// 没画成的插画不拿灰图顶替：这一刻照常演背景和立绘，画好后再放回来。
			const undrawn = new Set(
				db
					.prepare(
						"SELECT asset_id FROM asset WHERE work_id=? AND kind='cg' AND json_extract(placeholder_ref,'$.contentId')=json_extract(current_content_json,'$.contentId')",
					)
					.all(workId)
					.map((x) => String(x.asset_id)),
			)
			const { entries, pending } = pendingPictures(
				db,
				workId,
				registry,
				policy,
				old,
			)
			for (const id of pending)
				if (entries.get(id)?.type === 'cg') undrawn.add(id)
			const held: Use[] = []
			const scenes = parsed.scenes.map((scene, i) => ({
				...scene,
				lines: scene.lines.filter((line) => {
					if (line.type !== 'action') return true
					const assetId = String(line.args.asset)
					if (line.name === 'fg') {
						if (skipped.has(assetId)) return false
						if (!pending.has(assetId)) return true
					} else if (line.name !== 'cg' || !undrawn.has(assetId)) return true
					held.push({
						assetId,
						sceneId: chapter.sceneIds[i],
						usage: line.name,
						required: false,
					})
					return false
				}),
			}))
			const filtered =
				skipped.size || held.length ? formatScript(scenes) : source
			const names = nameplateRules(project, workId, bible)
			const script = normalizeNameplates(
				filtered,
				filtered === source
					? scenes
					: parseScript(filtered, { customMarks: marks }).scenes,
				names.rules,
				row.seq,
			)
			let textOnly = false
			if (policy === 'text' || policy === 'draft') {
				if (!current) return unchanged()
				const previous = parseScript(current.scene.script, {
					customMarks: Object.keys(current.scene.customMarks),
				})
				textOnly =
					isDeepStrictEqual(chapter.sceneIds, current.scene.chapter.sceneIds) &&
					isDeepStrictEqual(structural(scenes), structural(previous.scenes))
				// 整场改写丢光了背景和立绘：等导演重排，不让玩家看黑屏。
				const bare = scenes.find((scene, i) =>
					lostStaging(
						scene,
						previous.scenes[
							current.scene.chapter.sceneIds.indexOf(chapter.sceneIds[i])
						],
					),
				)
				if (bare)
					return {
						...unchanged(),
						problem: `场景「${bare.title}」没有背景和立绘了，要重排演出`,
					}
				if (
					(policy === 'draft' || !textOnly) &&
					!['published', 'ready', 'needs_attention'].includes(row.status)
				)
					return unchanged()
			}
			const speakerNames = withExtraSpeakers(
				names.speakerNames(chapterId),
				scenes,
				(id) => plannedAssetName(project, workId, id),
			)
			const speakers = Object.keys(speakerNames)
			const catalogue = scenes.some((scene) => sceneAudio(scene)?.music)
				? await readMusicCatalogue(project, volumeId, workId)
				: []
			const compiled = compileScript(script, {
				musicIds: new Set(catalogue.map((track) => track.id)),
				paragraphIds: chapter.paragraphIds,
				sceneIds: chapter.sceneIds,
				assets: pending.size ? [...entries.values()] : registry.entries,
				speakers,
				customMarks: marks,
			})
			const music: MusicTrack[] = []
			let musicProblem: string | undefined
			if (compiled.ok && catalogue.length) {
				const referenced = new Set(compiled.scenes.map((s) => s.audio?.music))
				for (const track of catalogue) {
					if (!referenced.has(track.id)) continue
					const path = workMusicPath(volumeId, workId, track)
					if (!(await readPublishedMusic(project, path, track))) {
						musicProblem = `配乐「${track.title}」缺失或损坏，请重新导入。`
						break
					}
					music.push(track)
				}
			}
			const uses: Use[] = compiled.ok
				? compiled.scenes.flatMap((scene, i) =>
						compiledSceneRefs(scene, chapter.sceneIds[i]),
					)
				: scenes.flatMap((scene, i) => sceneRefs(scene, chapter.sceneIds[i]))
			const files = new Map<string, Uint8Array>()
			const assets: FrozenAsset[] = []
			const placeholders = new Set(held.map((use) => use.assetId))
			for (const assetId of new Set(uses.map((u) => u.assetId))) {
				const entry = entries.get(assetId)
				const asset = project.store.getAsset(workId, assetId)
				if (entry && pending.has(assetId)) {
					if (policy === 'inspect') {
						const frozen = current?.assets.find((a) => a.id === assetId)
						if (!frozen || !(await project.exists(frozen.path)))
							missing.add(assetId)
						continue
					}
					const bytes = await placeholderBytes(entry.type)
					const { contentId } = contentRefForBytes(entry.path, bytes)
					const path = `volumes/${volumeId}/works/${workId}/published/${contentId}.webp`
					if (!files.has(path) && !(await project.exists(path)))
						files.set(path, bytes)
					placeholders.add(assetId)
					assets.push({
						...entry,
						status: 'placeholder',
						path,
						contentId,
						revision: asset?.revision ?? 0,
					})
					continue
				}
				const marker = db
					.prepare(
						'SELECT placeholder_ref FROM asset WHERE work_id=? AND asset_id=?',
					)
					.get(workId, assetId)?.placeholder_ref
				if (
					!entry?.path.endsWith('.webp') ||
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
				if (placeholder) placeholders.add(assetId)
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
				musicProblem ||
				!compiled.scenes.some((s) => s.beats.some((b) => b.line)) ||
				missing.size
			) {
				if (policy !== 'text' && policy !== 'draft')
					project.store.runInTransaction(() => {
						projection(project, ref, revision, [...uses, ...held])
						project.store.updateChapterStatus(
							workId,
							chapterId,
							'needs_attention',
						)
					})
				const error = compiled.diagnostics.find((d) => d.code.startsWith('E_'))
				const problem = missing.size
					? `缺少画面：${[...missing].map((id) => workAssetLabel(project, workId, id)).join('、')}`
					: error
						? `剧本第 ${error.line} 行：${error.message.replace(/。$/, '')}`
						: '剧本没有正文'
				return { ...unchanged(), problem: musicProblem ?? problem }
			}
			if (policy === 'draft' || (policy === 'text' && !textOnly)) {
				// 画面齐全的改稿直接上线；这一章还有在途制作或用到的图正在重画时，等它们一起交付。
				const frozen = textOnly && isDeepStrictEqual(assets, current?.assets)
				if (hasDownstream(db, ref, frozen ? [] : assets)) return unchanged()
			}
			const placeholderIds = [...placeholders]
			const scene: FrozenChapter = {
				...(music.length ? { music } : {}),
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
				isDeepStrictEqual(placeholderIds, old.placeholderIds) &&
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
					recordPublication(
						db,
						ref,
						publication,
						scene,
						assets,
						placeholderIds.length ||
							db
								.prepare(
									"SELECT 1 FROM crew_item WHERE work_id=? AND chapter_id=? AND status='open' AND source_kind='asset_failure'",
								)
								.get(workId, chapterId)
							? 'needs_attention'
							: 'published',
					)
					projection(project, ref, revision, [...uses, ...held])
					return { changed: true, publication }
				},
			})
		},
	)
}
