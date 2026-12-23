import { hash } from 'node:crypto'
import { readFileSync, realpathSync, statSync } from 'node:fs'
import { join, sep } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import type { IllustratedSource } from '../../contract/items'
import {
	type DomainProject,
	DomainProjectError,
	isProjectRelativePath,
} from '../project'
import { paragraphCitation } from '../source'

type SavedChoice = IllustratedSource & {
	visualDigest?: string
}

type IllustrationFile = {
	cachePath: string
	chapterTitle?: string
	paragraphId?: string
	inOutline?: boolean
	visualDigest?: string
	source: IllustratedSource
}

// 仅为有看图依据的资料员判断核对原件。文件版本只用来复用已验摘要，
// 改时间、原位覆盖或同名换文件都重新比字节；重开工程不沿用内存记录。
const originals = new WeakMap<
	DomainProject,
	Map<string, { version: string; digest: string }>
>()

function readScreeningFile(project: DomainProject, path: string) {
	const root = realpathSync(project.root)
	const file = realpathSync(join(root, path))
	if (!isProjectRelativePath(path) || !file.startsWith(root + sep))
		throw new DomainProjectError(
			'path_escape',
			`Project path escapes the project directory: ${path}`,
			path,
		)
	return readFileSync(file)
}

function originalDigest(project: DomainProject, path: string) {
	const stat = statSync(join(project.root, path), {
		bigint: true,
		throwIfNoEntry: false,
	})
	if (!stat) return
	const version = `${stat.dev}:${stat.ino}:${stat.size}:${stat.ctimeNs}:${stat.mtimeNs}`
	let memo = originals.get(project)
	if (!memo) {
		memo = new Map()
		originals.set(project, memo)
	}
	const cached = memo.get(path)
	if (cached?.version === version) return cached.digest
	const digest = hash('sha256', readScreeningFile(project, path))
	memo.set(path, { version, digest })
	return digest
}

// 模型和审阅页以同一份原图身份、当前原段位置为准。文件路径不进入 canvas 合同。
export function illustrationFiles(project: DomainProject, workId: string) {
	const anchors = project.database
		.prepare(
			`SELECT j.value AS image,l.volume_id,l.chapter_id,l.chapter_title,l.paragraph_id,
			c.participates_in_adaptation AS active
			FROM source_location l JOIN source_anchor a USING(anchor_id)
			LEFT JOIN chapter c USING(work_id,chapter_id),json_each(a.images_json) j
			WHERE l.work_id=? ORDER BY l.chapter_seq,l.paragraph_seq,j.key`,
		)
		.all(workId)
	const records = new Map<string, IllustrationFile>()
	for (const row of anchors) {
		const image = JSON.parse(String(row.image)) as {
			contentRef: { contentId: string; path: string }
		}
		const id = image.contentRef.contentId
		if (!records.has(id))
			records.set(id, {
				cachePath: image.contentRef.path,
				chapterTitle: String(row.chapter_title),
				paragraphId: String(row.paragraph_id),
				inOutline: Boolean(row.active),
				source: {
					illustrationId: id,
					chapterId: String(row.chapter_id),
					volumeId: String(row.volume_id),
					citation: paragraphCitation(
						project.database,
						workId,
						String(row.chapter_id),
						String(row.paragraph_id),
					),
					keep: true,
					category: '未分类',
					note: '',
					use: '制作参考',
					sceneIds: [],
				},
			})
	}
	for (const asset of project.store.listAssets(workId, {
		kind: 'illustration',
	})) {
		const data = asset.metadata
		const id =
			typeof data.illustrationId === 'string'
				? data.illustrationId
				: asset.assetId
		const previous = records.get(id)
		records.set(id, {
			...previous,
			cachePath: previous?.cachePath ?? asset.filePath,
			source: {
				...previous?.source,
				illustrationId: id,
				keep: data.selected !== false,
				use: typeof data.use === 'string' ? data.use : '制作参考',
				category: typeof data.category === 'string' ? data.category : '未分类',
				note: typeof data.note === 'string' ? data.note : '',
				sceneIds: Array.isArray(data.sceneIds)
					? data.sceneIds.filter((v): v is string => typeof v === 'string')
					: [],
			},
		})
	}
	const work = project.database
		.prepare('SELECT illustration_choices FROM work WHERE work_id=?')
		.get(workId)
	if (!work?.illustration_choices) return records
	const saved: SavedChoice[] = JSON.parse(String(work.illustration_choices))
	for (const row of saved) {
		const current = records.get(row.illustrationId)
		if (!current) continue
		const source: IllustratedSource = {
			...current.source,
			keep: row.keep,
			use: row.use,
			note: row.note,
			category: row.category,
			screenedBy: row.screenedBy,
			subjects: row.subjects,
		}
		if (row.screenedBy !== 'archivist') {
			current.source = source
			continue
		}
		const digest = row.visualDigest
		// 列表按页取图，只查实际读取的结论；失效时也不能沿用 asset 上的旧副本。
		records.set(row.illustrationId, {
			...current,
			visualDigest: digest,
			get source() {
				return digest && digest === originalDigest(project, current.cachePath)
					? source
					: {
							...current.source,
							keep: true,
							category: '未分类',
							note: '',
							use: '制作参考',
						}
			},
		})
	}
	return records
}

export function illustrationSources(
	project: DomainProject,
	workId: string,
): IllustratedSource[] {
	return Array.from(
		illustrationFiles(project, workId).values(),
		(file) => file.source,
	)
}

type IllustrationChoice = {
	illustrationId: string
	keep: boolean
	use?: string
	note?: string
	category?: string
}
export function screenIllustrations(
	project: DomainProject,
	workId: string,
	choices: IllustrationChoice[],
	screenedBy: 'user',
) {
	const sources = illustrationSources(project, workId)
	const selected = new Map(choices.map((c) => [c.illustrationId, c]))
	if (
		selected.size !== choices.length ||
		selected.size !== sources.length ||
		sources.some((s) => !selected.has(s.illustrationId))
	)
		throw new DomainProjectError(
			'conflict',
			'插图清单已变，请核对全部原图后再提交。',
		)
	const rows = sources.map((s) => ({
		...s,
		...selected.get(s.illustrationId),
		screenedBy,
	}))
	return saveScreening(project, workId, rows)
}

function saveScreening(
	project: DomainProject,
	workId: string,
	rows: IllustratedSource[],
) {
	const selected = new Map(rows.map((row) => [row.illustrationId, row]))
	project.database
		.prepare('UPDATE work SET illustration_choices=? WHERE work_id=?')
		.run(JSON.stringify(rows), workId)
	for (const asset of project.store.listAssets(workId, {
		kind: 'illustration',
	})) {
		const choice = selected.get(
			typeof asset.metadata.illustrationId === 'string'
				? asset.metadata.illustrationId
				: asset.assetId,
		)
		if (choice?.screenedBy)
			project.store.upsertAsset({
				...asset,
				metadata: {
					...asset.metadata,
					illustrationId: choice.illustrationId,
					selected: choice.keep,
					keep: choice.keep,
					use: choice.use,
					category: choice.category,
					note: choice.note,
					screenedBy: choice.screenedBy,
				},
			})
	}
	return rows
}

// 资料员原工具以插图自身的身份写选择。只把当前原图的实际结论并入门禁，
// 不按列表位置配对，不拿旧的资料员判断覆盖创作者后来明确提交的取舍。
export async function importArchivistScreening(
	project: DomainProject,
	workId: string,
	volumeId: string,
	signal?: AbortSignal,
) {
	const path = `volumes/${volumeId}/works/${workId}/illustrations-screening.json`
	if (!(await project.exists(path))) return
	const bytes = await project.readFile(path)
	signal?.throwIfAborted()
	const { entries } = JSON.parse(bytes.toString('utf8')) as {
		entries: Record<string, ScreeningEntry>
	}
	project.store.runInTransaction(() =>
		applyArchivistScreening(project, workId, entries),
	)
}

interface ScreeningEntry {
	illustrationId: string
	cachePath?: string
	visualDigest?: string
	decision: string
	category?: string
	note?: string
	subjects?: IllustratedSource['subjects']
}

export function applyArchivistScreening(
	project: DomainProject,
	workId: string,
	entries: Record<string, ScreeningEntry>,
	current = illustrationFiles(project, workId),
) {
	let changed = false
	const merged = Array.from(
		current.values(),
		({ source: image, cachePath, visualDigest }): SavedChoice => {
			if (image.screenedBy === 'user') return image
			const entry = entries[image.illustrationId]
			if (
				!entry?.visualDigest ||
				entry.cachePath !== cachePath ||
				entry.visualDigest !== originalDigest(project, cachePath)
			)
				return image.screenedBy === 'archivist'
					? { ...image, visualDigest }
					: image
			if (
				entry.illustrationId !== image.illustrationId ||
				!['keep', 'reject'].includes(entry.decision)
			)
				throw new DomainProjectError(
					'invalid_document',
					'原书插图的筛选结论与原图不匹配。',
				)
			const next: SavedChoice = {
				...image,
				keep: entry.decision === 'keep',
				category: entry.category ?? '未分类',
				note: entry.note ?? '',
				subjects: entry.subjects,
				screenedBy: 'archivist',
				visualDigest: entry.visualDigest,
			}
			if (
				image.keep !== next.keep ||
				image.note !== next.note ||
				image.category !== next.category ||
				image.screenedBy !== next.screenedBy ||
				!isDeepStrictEqual(image.subjects, next.subjects)
			)
				changed = true
			return next
		},
	)
	if (changed) saveScreening(project, workId, merged)
}
