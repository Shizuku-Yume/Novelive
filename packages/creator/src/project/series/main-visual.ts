import type { Project } from '../document'

/** 主视觉在工程内的位置。工程按素材登记查找，导出包写在固定路径。 */
export function resolveWorkMainVisualPath(
	project: Project,
	volumeId: string,
	workId: string,
): string {
	const row = project.database
		.prepare(`SELECT json_extract(current_content_json,'$.path') path FROM asset
		WHERE work_id=? AND kind='style' AND current_content_json IS NOT NULL
		ORDER BY json_extract(metadata_json,'$.primaryStyle') IS 1 DESC,rowid LIMIT 1`)
		.get(workId)
	return typeof row?.path === 'string'
		? row.path
		: `volumes/${volumeId}/works/${workId}/assets/style/main-visual.webp`
}
