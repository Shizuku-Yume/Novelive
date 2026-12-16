import type { AssetRecord, DomainProject } from '../project'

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
