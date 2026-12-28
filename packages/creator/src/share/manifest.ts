import { createHash, randomUUID } from 'node:crypto'
import { readdir } from 'node:fs/promises'
import { join, posix } from 'node:path'
import {
	type AssetRegistry,
	defaultWorkSettings,
	type MusicTrack,
	type ProjectScope,
	projectFiles,
	type Work,
} from '@novelive/format/model'
import {
	includePackageEntry,
	nextExportVersion,
	packageMimetype,
} from '@novelive/format/package'
import {
	exportPackage,
	PackageCodecError,
	type PackageExportOptions,
	type PackageWork,
} from '@novelive/format/package/codec'
import { parseScript, sceneAudio } from '@novelive/format/script'
import type { ExportPreview, Release } from '../contract/share'
import { DomainProject, primaryStyle } from '../domain'
import { withStature } from '../domain/assets'
import { resolveInheritedBible } from '../domain/bible'
import { readPublishedMusic, workMusicPath } from '../domain/music'
import {
	type FrozenChapter,
	nameplateRules,
	snapshot,
} from '../domain/publication'
import { optionalFile } from '../project'

type Selection = {
	projectRoot: string
	scope: ProjectScope
	includeSource?: boolean
}
type Frozen = {
	projectRoot: string
	works: PackageWork[]
	entries: { path: string; data: Buffer }[]
}
// 按操作持有实际字节。成功提交某一版本后，同时释放同一作品已无法再导出的旧预览。
const pending = new Map<string, Frozen>()
const hash = (data: Buffer) => createHash('sha256').update(data).digest('hex')
const json = (doc: object) =>
	Buffer.from(`${JSON.stringify(doc, null, '\t')}\n`)
function error(message: string): never {
	throw new PackageCodecError('invalid_selection', message)
}
function stale(): never {
	throw new PackageCodecError('stale_export', '快照已失效，请刷新导出预览。')
}

type State = {
	project: DomainProject
	files: Map<string, Buffer>
	warnings: ExportPreview['warnings']
	includeSource: boolean
}
type Publication = NonNullable<ReturnType<typeof snapshot>>
async function source(
	state: State,
	release: Release,
	chapterId: string,
	frozen: Publication,
) {
	const { project, files } = state
	const rows = project.database
		.prepare(
			'SELECT l.paragraph_id,a.body,a.images_json FROM source_location l JOIN source_anchor a USING(anchor_id) WHERE l.work_id=? AND l.chapter_id=? ORDER BY l.paragraph_seq',
		)
		.all(release.workId, chapterId)
	const ids = new Set(frozen.scene.chapter.paragraphIds)
	const paragraphs = rows.filter((row) => ids.has(String(row.paragraph_id)))
	if (!paragraphs.length) return
	const path = `source/chapters/${release.workId}-${chapterId}.txt`
	files.set(
		path,
		Buffer.from(paragraphs.map((r) => String(r.body)).join('\n\n')),
	)
	release.sourceEntries.push(path)
	const locations = []
	for (const row of paragraphs) {
		const images = JSON.parse(String(row.images_json)) as {
			contentRef: { path: string; contentId: string }
			position: string
			order: number
		}[]
		const originals = []
		for (const image of images) {
			const from = image.contentRef.path
			if (
				!/^source\/(?:images|imports\/(?:[a-z0-9_-]+\/)?illustrations)\/[^/]+\.(?:png|jpe?g|webp|avif|gif)$/i.test(
					from,
				)
			)
				continue
			const bytes = await project.readFile(from)
			const to = `source/images/${hash(bytes)}${posix.extname(from)}`
			files.set(to, bytes)
			if (!release.sourceEntries.includes(to)) release.sourceEntries.push(to)
			originals.push({
				...image,
				contentRef: { ...image.contentRef, path: to },
			})
		}
		locations.push({
			paragraphId: row.paragraph_id,
			bytes: Buffer.byteLength(String(row.body)),
			images: originals,
		})
	}
	return { path, locations }
}

/** 设定集与术语表随包走：装包的人能扮演原作人物，导入为工程的人能接着做。 */
async function freezeBible({ project, files }: State, scope: ProjectScope) {
	const { path: glossary } = projectFiles.glossary(scope)
	const base = posix.dirname(glossary)
	const names =
		(await optionalFile(() =>
			readdir(join(project.root, base, 'bible'), { recursive: true }),
		)) ?? []
	for (const path of [
		glossary,
		...names.map((name) =>
			posix.join(base, 'bible', name.replaceAll('\\', '/')),
		),
	]) {
		if (!path.endsWith('.json') || !includePackageEntry(path, false)) continue
		const bytes = await optionalFile(() => project.readFile(path))
		if (bytes) files.set(path, bytes)
	}
}

// Only the frozen, playable script counts. Escaped braces, ordinary custom
// marks named form and dialogue mentioning @shadow still work on reader 1.
function requiredReader({ script, customMarks }: FrozenChapter) {
	if (!/@(?:shadow|sound|music)|\{form/.test(script)) return 1
	const { scenes } = parseScript(script, {
		customMarks: Object.keys(customMarks),
	})
	if (scenes.some((scene) => sceneAudio(scene) !== undefined)) return 3
	const needsReader2 = scenes.some((scene) =>
		scene.lines.some((line) => {
			if (line.type === 'action') return line.name === 'shadow'
			if (line.type !== 'text' || line.kind !== 'narration') return false
			const first = line.content[0]
			return first?.type === 'open' && first.name === 'form' && !!first.argument
		}),
	)
	return needsReader2 ? 2 : 1
}

async function freezeWork(
	state: State,
	volumeId: string,
	work: Work,
	order: number,
) {
	const { project, files, warnings } = state
	const { workId, title } = work
	const version = nextExportVersion(work.version)
	// A fork can drop the last cue from a reader-3 release.
	let minReaderVersion = work.minReaderVersion === 3 ? 1 : work.minReaderVersion
	const music = new Map<string, MusicTrack>()
	const scope = { level: 'work' as const, volumeId, workId }
	const file = projectFiles.work(volumeId, workId)
	const root = posix.dirname(file.path)
	const stats = {
		sprite: { bytes: 0, count: 0 },
		background: { bytes: 0, count: 0 },
		expression: { bytes: 0, count: 0 },
		cg: { bytes: 0, count: 0 },
	}
	const release: Release = {
		volumeId,
		workId,
		title,
		order,
		version,
		chapterCount: work.chapterIds.length,
		playableCount: 0,
		chapters: [],
		coverRef: null,
		adoptedAssets: [],
		assetStats: stats,
		sourceEntries: [],
	}
	const registry = new Map<string, AssetRegistry['entries'][number]>()
	const bible = await resolveInheritedBible(project, scope)
	const characters = bible.character
	const names = nameplateRules(project, workId, bible)
	const counted = new Set<string>()
	function adopt(
		path: string,
		bytes: Buffer,
		type: AssetRegistry['entries'][number]['type'],
	) {
		if (counted.has(path)) return
		counted.add(path)
		files.set(path, bytes)
		release.adoptedAssets.push(path)
		const key =
			type === 'character'
				? 'sprite'
				: type === 'location' || type === 'variant'
					? 'background'
					: type
		stats[key].count++
		stats[key].bytes += bytes.length
	}
	for (const [index, chapterId] of work.chapterIds.entries()) {
		const ref = { workId, chapterId, volumeId }
		const doc = projectFiles.chapter(ref)
		const frozen = snapshot(project.database, workId, chapterId)
		const chapterTitle =
			frozen?.scene.chapter.title ?? (await project.read(doc)).title
		const item: Release['chapters'][number] = {
			chapterId,
			title: chapterTitle,
			order: index,
			content: 'directory_only',
			publicationId: null,
			chapterRevision: null,
			sceneRefs: [],
			assetRefs: [],
			placeholderIds: [],
		}
		release.chapters.push(item)
		files.set(
			doc.path,
			json({
				formatVersion: 1,
				chapterId,
				title: chapterTitle,
				sceneIds: [],
				paragraphIds: [],
				cg: [],
				published: false,
			}),
		)
		if (!frozen) continue
		const { scene, publication } = frozen
		const assets = withStature(frozen.assets, characters)
		const { chapter, script, speakers, speakerNames, customMarks } = scene
		const refs: (typeof assets)[number][] = []
		const contents = new Map<string, Buffer>()
		for (const entry of assets) {
			const bytes = await optionalFile(() => project.readFile(entry.path))
			if (!bytes || hash(bytes) !== entry.contentId) {
				warnings.push({
					workId,
					chapterId,
					title: chapterTitle,
					assetId: entry.id,
					reason: 'missing',
				})
				continue
			}
			const path = `${root}/assets/published/${entry.contentId}.webp`
			refs.push({ ...entry, path })
			contents.set(path, bytes)
			if (project.store.getAsset(workId, entry.id)?.status === 'stale')
				warnings.push({
					workId,
					chapterId,
					title: chapterTitle,
					assetId: entry.id,
					reason: 'stale',
				})
		}
		if (refs.length !== assets.length) continue
		if (minReaderVersion < 3)
			minReaderVersion = Math.max(minReaderVersion, requiredReader(scene))
		for (const track of scene.music ?? []) {
			const path = workMusicPath(volumeId, workId, track)
			const previous = music.get(track.id)
			if (previous && workMusicPath(volumeId, workId, previous) !== path)
				error('已发布章节中的配乐编号冲突，请重新发布。')
			music.set(track.id, track)
			if (files.has(path)) continue
			const bytes = await readPublishedMusic(project, path, track)
			if (!bytes) error(`配乐「${track.title}」缺失或损坏，请重新导入。`)
			files.set(path, bytes)
			release.assetStats.music ??= { count: 0, bytes: 0 }
			release.assetStats.music.count++
			release.assetStats.music.bytes += bytes.length
		}
		for (const assetId of publication.placeholderIds)
			warnings.push({
				workId,
				chapterId,
				title: chapterTitle,
				assetId,
				reason: 'placeholder',
			})
		for (const entry of refs) {
			const bytes = contents.get(entry.path)
			if (!bytes) stale()
			adopt(entry.path, bytes, entry.type)
			registry.set(entry.id, entry)
		}
		const sources = script.split(/\n\n(?=scene\s)/)
		if (sources.length !== chapter.sceneIds.length) stale()
		for (const [i, id] of chapter.sceneIds.entries()) {
			const path = projectFiles.scene(ref, id)
			item.sceneRefs.push(path)
			files.set(path, Buffer.from(sources[i]))
		}
		item.content = 'playable'
		item.publicationId = publication.publicationId
		item.chapterRevision = publication.chapterRevision
		item.assetRefs = refs.map((r) => r.path)
		item.placeholderIds = publication.placeholderIds
		release.playableCount++
		const original = state.includeSource
			? await source(state, release, chapterId, frozen)
			: undefined
		files.set(
			doc.path,
			json({
				formatVersion: 1,
				chapterId,
				title: chapterTitle,
				sceneIds: chapter.sceneIds,
				cg: chapter.cg.filter((c) => refs.some((a) => a.id === c.id)),
				paragraphIds: chapter.paragraphIds,
				published: true,
				original,
				publication: {
					publicationId: item.publicationId,
					chapterRevision: item.chapterRevision,
					placeholderIds: item.placeholderIds,
					assets: refs,
					music: scene.music,
					speakers,
					speakerNames: names.speakerNames(chapterId, speakerNames),
					customMarks,
				},
			}),
		)
	}
	const local = await project.readOptional(projectFiles.assetRegistry(scope))
	for (const entry of withStature(local?.entries ?? [], characters)) {
		const active = project.store.getAsset(workId, entry.id)
		if (
			!active?.currentContent ||
			active.status === 'pending' ||
			active.scopeLevel !== 'work' ||
			entry.path !== active.currentContent.path ||
			!entry.path.startsWith(`${root}/assets/`) ||
			!entry.path.endsWith('.webp') ||
			!includePackageEntry(entry.path, false)
		)
			continue
		const bytes = await optionalFile(() => project.readFile(entry.path))
		if (!bytes || hash(bytes) !== active.currentContent.contentId) {
			warnings.push({ workId, title, assetId: entry.id, reason: 'missing' })
			continue
		}
		if (
			active.status === 'stale' &&
			!warnings.some(
				(w) =>
					w.workId === workId && w.assetId === entry.id && w.reason === 'stale',
			)
		)
			warnings.push({ workId, title, assetId: entry.id, reason: 'stale' })
		if (
			registry.get(entry.id)?.path ===
			`${root}/assets/published/${active.currentContent.contentId}.webp`
		)
			continue
		adopt(entry.path, bytes, entry.type)
		registry.set(entry.id, entry)
	}
	files.set(
		projectFiles.assetRegistry(scope).path,
		json({ formatVersion: 1, entries: [...registry.values()] }),
	)
	const style = primaryStyle(project, workId)
	const cover = `${root}/assets/style/main-visual.webp`
	const current = style?.currentContent
	const coverBytes = await optionalFile(() =>
		project.readFile(current?.path ?? cover),
	)
	if (coverBytes && (!current || hash(coverBytes) === current.contentId)) {
		files.set(cover, coverBytes)
		release.coverRef = cover
		release.adoptedAssets.push(cover)
	} else if (current)
		warnings.push({ workId, title, assetId: style.assetId, reason: 'missing' })
	const released = {
		formatVersion: work.formatVersion,
		workId,
		title,
		version,
		chapterIds: work.chapterIds,
		minReaderVersion,
		...(music.size ? { music: [...music.values()] } : {}),
		appVersion: work.appVersion,
		language: work.language,
		settings: {
			...defaultWorkSettings(),
			customMarks: work.settings.customMarks,
			accent: work.settings.accent,
			accentSource: work.settings.accentSource,
		},
		release,
	}
	files.set(file.path, json(released))
	return { work: released, volumeId }
}

export async function previewExport({
	projectRoot,
	scope,
	includeSource = false,
}: Selection): Promise<ExportPreview> {
	using project = await DomainProject.open(projectRoot)
	const series = await project.read(projectFiles.series)
	const ids = scope.level === 'series' ? series.volumeIds : [scope.volumeId]
	const files = new Map<string, Buffer>()
	const warnings: ExportPreview['warnings'] = []
	const volumes: ExportPreview['volumes'] = []
	const works: PackageWork[] = []
	files.set(
		projectFiles.series.path,
		json({
			formatVersion: 1,
			seriesId: series.seriesId,
			title: series.title,
			volumeIds: ids,
		}),
	)
	const state = { project, files, warnings, includeSource }
	await freezeBible(state, { level: 'series' })
	for (const [order, volumeId] of ids.entries()) {
		if (!series.volumeIds.includes(volumeId)) error('所选卷不在本系列。')
		const doc = projectFiles.volume(volumeId)
		const volume = await project.read(doc)
		const workIds = scope.level === 'work' ? [scope.workId] : volume.workIds
		files.set(
			doc.path,
			json({ formatVersion: 1, volumeId, title: volume.title, workIds }),
		)
		await freezeBible(state, { level: 'volume', volumeId })
		const items: Release[] = []
		for (const [i, workId] of workIds.entries()) {
			if (
				!volume.workIds.includes(workId) ||
				works.some((w) => w.work.workId === workId)
			)
				error('所选作品与目录不符。')
			const work = await project.read(projectFiles.work(volumeId, workId))
			if (work.workId !== workId) error('作品身份与目录不符。')
			await freezeBible(state, { level: 'work', volumeId, workId })
			const result = await freezeWork(state, volumeId, work, i)
			works.push(result)
			items.push(result.work.release)
		}
		volumes.push({ volumeId, title: volume.title, order, works: items })
	}
	if (!works.length) error('所选范围没有作品。')
	const manifestId = randomUUID()
	const entries = [...files].map(([path, data]) => ({ path, data }))
	pending.set(manifestId, { works, entries, projectRoot })
	const list = [
		{ path: packageMimetype.path, data: Buffer.from(packageMimetype.content) },
		...entries,
	]
	return structuredClone({
		manifestId,
		scope,
		includeSource,
		seriesId: series.seriesId,
		volumes,
		warnings,
		entries: list.map(({ path, data }) => ({
			path,
			bytes: data.length,
			sha256: hash(data),
		})),
	})
}
export async function exportProject(
	options: Pick<
		PackageExportOptions,
		'destination' | 'signal' | 'onProgress'
	> & { manifestId: string },
) {
	const frozen = pending.get(options.manifestId)
	if (!frozen) stale()
	using project = await optionalFile(() =>
		DomainProject.open(frozen.projectRoot),
	)
	if (!project) stale()
	const writes = []
	for (const { volumeId, work } of frozen.works) {
		const file = projectFiles.work(volumeId, work.workId)
		const current = await project.readOptional(file)
		if (!current || current.version !== work.version - 1) stale()
		writes.push({ file, workId: work.workId, version: work.version })
	}
	await exportPackage({
		...options,
		entries: frozen.entries,
		works: frozen.works,
	})
	for (const { file, workId, version } of writes) {
		await project.locks.withLock(`settings:${workId}`, async () => {
			const current = await project.read(file)
			await project.write(file, { ...current, version })
		})
	}
	for (const [id, preview] of pending) {
		if (
			preview.projectRoot === frozen.projectRoot &&
			preview.works.some((a) =>
				frozen.works.some(
					(b) =>
						a.work.workId === b.work.workId && a.work.version <= b.work.version,
				),
			)
		)
			pending.delete(id)
	}
	return frozen.works.map(({ work: { workId, version } }) => ({
		workId,
		version,
	}))
}
