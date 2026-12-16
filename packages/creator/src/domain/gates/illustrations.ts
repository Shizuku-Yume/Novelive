import type { IllustratedSource } from '../../contract/items'
import { type DomainProject, DomainProjectError } from '../project'
import { paragraphCitation } from '../source'

export function illustrationSources(
	project: DomainProject,
	workId: string,
): IllustratedSource[] {
	const anchors = project.database
		.prepare(
			`SELECT j.value AS image,l.volume_id,l.chapter_id,l.paragraph_id FROM source_location l JOIN source_anchor a USING(anchor_id),json_each(a.images_json) j WHERE l.work_id=? ORDER BY l.chapter_seq,l.paragraph_seq`,
		)
		.all(workId)
	const records = new Map<string, IllustratedSource>()
	for (const row of anchors) {
		const image = JSON.parse(String(row.image)) as {
			contentRef: { contentId: string }
		}
		const id = image.contentRef.contentId
		if (!records.has(id))
			records.set(id, {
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
			illustrationId: id,
			keep: data.selected !== false,
			use: typeof data.use === 'string' ? data.use : '制作参考',
			category: typeof data.category === 'string' ? data.category : '未分类',
			note: typeof data.note === 'string' ? data.note : '',
			sceneIds: Array.isArray(data.sceneIds)
				? data.sceneIds.filter((v): v is string => typeof v === 'string')
				: [],
		})
	}
	const saved = project.database
		.prepare('SELECT illustration_choices FROM work WHERE work_id=?')
		.get(workId)?.illustration_choices
	if (saved)
		for (const row of JSON.parse(String(saved)) as IllustratedSource[]) {
			const current = records.get(row.illustrationId)
			if (current)
				records.set(row.illustrationId, {
					...current,
					keep: row.keep,
					use: row.use,
					note: row.note,
					category: row.category,
					screenedBy: row.screenedBy,
				})
		}
	return [...records.values()]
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
	screenedBy: 'user' | 'archivist',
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
	const rows = sources.map((s) =>
		screenedBy === 'archivist' && s.screenedBy === 'user'
			? s
			: { ...s, ...selected.get(s.illustrationId), screenedBy },
	)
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
		entries: Record<
			string,
			{
				illustrationId: string
				decision: string
				category?: string
				note?: string
			}
		>
	}
	const current = illustrationSources(project, workId)
	let changed = false
	const merged = current.map((image): IllustratedSource => {
		if (image.screenedBy === 'user') return image
		const entry = entries[image.illustrationId]
		if (!entry) return image
		if (
			entry.illustrationId !== image.illustrationId ||
			!['keep', 'reject'].includes(entry.decision)
		)
			throw new DomainProjectError(
				'invalid_document',
				'原书插图的筛选结论与原图不匹配。',
			)
		const next: IllustratedSource = {
			...image,
			keep: entry.decision === 'keep',
			category: entry.category ?? '未分类',
			note: entry.note ?? '',
			screenedBy: 'archivist',
		}
		if (
			image.keep !== next.keep ||
			image.note !== next.note ||
			image.category !== next.category ||
			image.screenedBy !== next.screenedBy
		)
			changed = true
		return next
	})
	if (changed)
		project.store.runInTransaction(() => saveScreening(project, workId, merged))
}
