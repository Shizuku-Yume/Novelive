import { overlayEntries, projectFiles } from '@novelive/format/model'
import type { Project } from '../document'
import { optionalFile, scopeLevels } from './resolve'

/**
 * 解析作品当前生效画风条目对应的主视觉工程内路径
 * （与 productionBible + visual-workbench.mainVisualPath 同一分层优先级与所有者判定，
 * 但只读各级 `bible/style.json`，供 library.list 与 work.restoreDerivedAccent 轻量复用）。
 */
export async function resolveWorkMainVisualPath(
	project: Project,
	volumeId: string,
	workId: string,
): Promise<string> {
	const workScope = { level: 'work' as const, volumeId, workId }
	const levels = await Promise.all(
		scopeLevels(workScope).map(async (scope) => ({
			scope,
			entries:
				(await optionalFile(() => project.read(projectFiles.style(scope))))
					?.entries ?? [],
		})),
	)
	const overlaid = overlayEntries(...levels.map((level) => level.entries))
	const seriesEntries = levels[0]?.entries ?? []
	const confirmed = (entries: typeof overlaid) =>
		entries.find(
			({ status, references }) => status === 'confirmed' && references?.length,
		)
	const approved = confirmed(overlaid) ?? confirmed(seriesEntries)
	const seriesStyle =
		!approved && !overlaid.some(({ status }) => status === 'confirmed')
			? seriesEntries.find(({ status }) => status === 'confirmed')
			: undefined
	const style =
		approved ??
		seriesStyle ??
		overlaid.find(({ status }) => status === 'confirmed') ??
		overlaid[0]
	const ownerScope = style
		? (levels.findLast((level) =>
				level.entries.some((entry) => entry.id === style.id),
			)?.scope ?? workScope)
		: workScope
	return projectFiles
		.style(ownerScope)
		.path.replace('bible/style.json', 'assets/style/main-visual.webp')
}
