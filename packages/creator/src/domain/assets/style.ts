import { projectFiles, type Style, type Work } from '@novelive/format/model'
import { originalPlates } from '../illustrations'
import {
	type AssetRecord,
	type DomainProject,
	DomainProjectError,
} from '../project'

// 制作、验收和采用均以作品的正式主视觉为准；画风设定文档/参考图快照不是主视觉。
export function primaryStyle(
	project: DomainProject,
	workId: string,
	assets: AssetRecord[] = project.store.listAssets(workId),
) {
	const styles = assets.filter((asset) => asset.kind === 'style')
	return (
		styles.find((style) => style.metadata.primaryStyle === true) ?? styles[0]
	)
}

type WorkStyleReference = NonNullable<Work['styleReference']>
export type WorkStyleLoader = (
	project: DomainProject,
	scope: { workId: string; volumeId: string },
	styleId: string,
) => Promise<WorkStyleReference>
const readers = new WeakMap<DomainProject, WorkStyleLoader>()

export function bindWorkStyleLoader(
	project: DomainProject,
	loader: WorkStyleLoader | undefined,
) {
	if (loader) readers.set(project, loader)
}

export function workVisualIdea(project: DomainProject, workId: string) {
	return project.store.getWork(workId)?.metadata.visualIdea as
		| { styleId?: string; extraStyleText?: string }
		| undefined
}

/** 仅为新绘制/新冻结解析。重试直接读已有快照，不再访问画风库。 */
export async function resolveWorkImageStyle(
	project: DomainProject,
	scope: { workId: string; volumeId: string },
	style?: Style,
): Promise<Style | undefined> {
	const { workId, volumeId } = scope
	const idea = workVisualIdea(project, workId)
	let selected = (
		await project.readOptional(projectFiles.work(volumeId, workId))
	)?.styleReference
	if (!selected && typeof idea?.styleId === 'string' && idea.styleId) {
		const read = readers.get(project)
		if (!read)
			throw new DomainProjectError(
				'not_found',
				'所选画风尚未复制；请在作品中重新选择已入库画风。',
			)
		selected = await read(project, scope, idea.styleId)
	}
	if (!selected) {
		if (style?.references?.length) return style
		// 没选画风库：原书彩图定画法，没有彩图就跟已定稿的主视觉走。
		const plates = await originalPlates(project, workId)
		const main = primaryStyle(project, workId)?.currentContent
		const references = plates.length
			? plates.map((path) => ({ path, description: '原书彩图' }))
			: main
				? [{ path: main.path, description: '主视觉' }]
				: undefined
		if (!references) return style
		return {
			...(style ?? { id: 'work_style', status: 'confirmed', description: '' }),
			...(plates.length ? { source: { kind: 'illustration' } } : {}),
			references,
		}
	}
	const references = [...(style?.references ?? [])]
	const paths = new Set(references.map(({ path }) => path))
	for (const { contentRef, assetType } of selected.samples) {
		const { path } = contentRef
		if (paths.has(path)) continue
		paths.add(path)
		references.push({
			path,
			assetType,
			origin: 'sample',
			description: selected.name,
		})
	}
	const supplement = new Set([
		style?.description,
		style?.supplement,
		idea?.extraStyleText,
	])
	supplement.delete(selected.description)
	return {
		...(style ?? { id: 'work_style', status: 'confirmed' }),
		source: {
			kind: 'library',
			styleId: selected.styleId,
			version: selected.version,
		},
		description: selected.description,
		supplement: [...supplement].filter(Boolean).join('\n') || undefined,
		negativePrompts: [
			...new Set([
				...selected.negativePrompts,
				...(style?.negativePrompts ?? []),
			]),
		],
		references,
		noReferenceImage: undefined,
	}
}
