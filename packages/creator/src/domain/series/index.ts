import { projectFiles } from '@novelive/format/model'
import type { SeriesView } from '../../contract/series'
import { primaryStyle, resolveInheritedAssetRegistry } from '../assets'
import { resolveInheritedBible } from '../bible'
import { outlineRevision, prepareOutline } from '../outline'
import {
	commitDomainWrite,
	type DomainProject,
	DomainProjectError,
} from '../project'
import { type ReadChapterScriptsResult, readChapterScripts } from '../script'

export { carryEarlierVolumes, earlierDigests } from './carry'

export async function renameWork(
	project: DomainProject,
	workId: string,
	title: string,
	expectedOutlineRevision: number,
) {
	return project.locks.withLock('settings:' + workId, async () => {
		const prepared = await prepareOutline(project, workId, {
			baseRevisions: [{ workId, outlineRevision: expectedOutlineRevision }],
			renames: [{ kind: 'work', id: workId, workId, title }],
		})
		await commitDomainWrite(project, {
			files: prepared.files,
			record() {
				prepared.record()
				project.database
					.prepare(
						'UPDATE work SET projection_seq=projection_seq+1 WHERE work_id=?',
					)
					.run(workId)
			},
		})
		return {
			workId,
			title: title.trim(),
			outlineRevision: outlineRevision(project, workId),
		}
	})
}

// 工程的 series.json 是唯一顺序来源。安装条目和书库绑定不参与工程调序。
export async function readSeries(
	project: DomainProject,
	owner: string,
	copy: (path: string) => Promise<string | undefined>,
): Promise<SeriesView> {
	const series = await project.read(projectFiles.series)
	const result: SeriesView = {
		seriesId: series.seriesId,
		title: series.title,
		cover: null,
		volumes: [],
		characters: [],
		totals: {
			volumes: 0,
			works: 0,
			chapters: 0,
			characters: 0,
			published: 0,
			images: 0,
		},
	}
	const works = new Set<string>()
	const images = new Set<string>()
	const roles = new Map<string, { name: string; works: Set<string> }>()
	for (const [index, volumeId] of series.volumeIds.entries()) {
		const doc = await project.read(projectFiles.volume(volumeId))
		const volume: SeriesView['volumes'][number] = {
			volumeId,
			title: doc.title,
			readingOrder: index + 1,
			works: [],
			cover: null,
		}
		for (const workId of doc.workIds) {
			if (works.has(workId))
				throw new DomainProjectError('conflict', '作品不能同时属于多个分卷。')
			const actual = project.store.getWork(workId)
			if (!actual || actual.volumeId !== volumeId)
				throw new DomainProjectError('conflict', '卷与作品的目录归属不一致。')
			works.add(workId)
			const workDoc = await project.read(projectFiles.work(volumeId, workId))
			const style = primaryStyle(project, workId)
			const src = style?.currentContent
				? await copy(style.currentContent.path)
				: undefined
			const cover = src && style ? { src, revision: style.revision } : null
			volume.cover ??= cover
			result.cover ??= cover
			const scope = { level: 'work', volumeId, workId } as const
			const bible = await resolveInheritedBible(project, scope)
			const { registry } = await resolveInheritedAssetRegistry(project, scope)
			const cast = new Set<string>()
			const assetCast = new Map(
				registry.entries.map((e) => [e.id, e.depicts?.characters ?? []]),
			)
			const chapters: SeriesView['volumes'][number]['works'][number]['chapters'] =
				[]
			for (const row of project.database
				.prepare(
					'SELECT chapter_id,title,participates_in_adaptation,publication_id FROM chapter WHERE work_id=? ORDER BY seq,chapter_id',
				)
				.all(workId)) {
				const chapterId = String(row.chapter_id)
				const published = row.publication_id !== null
				if (published) result.totals.published++
				chapters.push({
					chapterId,
					title: String(row.title),
					readingOrder: chapters.length + 1,
					participatesInAdaptation: Boolean(row.participates_in_adaptation),
					published,
				})
			}
			function collectCast({ scenes }: ReadChapterScriptsResult) {
				for (const { parsed } of scenes) {
					for (const scene of parsed) {
						for (const line of scene.lines) {
							if (line.type === 'text' && line.speaker) cast.add(line.speaker)
							if (line.type === 'action' && line.args.asset)
								for (const id of assetCast.get(String(line.args.asset)) ?? [])
									cast.add(id)
						}
					}
				}
			}
			// 每章内部还会并行读场次。限制同时在读的章节，仍按目录顺序处理结果和错误。
			const batchSize = 4
			for (let i = 0; i < chapters.length; i += batchSize) {
				const scripts = await Promise.allSettled(
					chapters
						.slice(i, i + batchSize)
						.map(({ chapterId }) =>
							readChapterScripts(project, { workId, volumeId, chapterId }),
						),
				)
				for (const script of scripts) {
					if (script.status === 'rejected') throw script.reason
					collectCast(script.value)
				}
			}
			for (const person of bible.character) {
				if (
					person.firstSeenChapter &&
					chapters.some((c) => c.chapterId === person.firstSeenChapter)
				)
					cast.add(person.id)
				if (!cast.has(person.id)) continue
				const entry = roles.get(person.id) ?? {
					name: person.name,
					works: new Set<string>(),
				}
				entry.works.add(workId)
				roles.set(person.id, entry)
			}
			let hasArtwork = false
			for (const asset of project.store.listAssets(workId)) {
				if (!asset.currentContent) continue
				hasArtwork = true
				images.add(asset.currentContent.contentId)
			}
			result.totals.chapters += chapters.length
			volume.works.push({
				workId,
				title: workDoc.title,
				readingOrder: volume.works.length + 1,
				outlineRevision: outlineRevision(project, workId),
				hasArtwork,
				chapters,
				characterIds: bible.character
					.filter((c) => cast.has(c.id))
					.map((c) => c.id),
				cover,
			})
		}
		result.volumes.push(volume)
	}
	if (!works.has(owner))
		throw new DomainProjectError('not_found', '此作品不属于当前工程。')
	for (const [characterId, entry] of roles)
		result.characters.push({
			characterId,
			name: entry.name,
			workIds: [...entry.works],
			workCount: entry.works.size,
		})
	Object.assign(result.totals, {
		volumes: result.volumes.length,
		works: works.size,
		characters: roles.size,
		images: images.size,
	})
	return result
}
