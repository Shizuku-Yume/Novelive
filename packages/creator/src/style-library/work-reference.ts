import { readFile } from 'node:fs/promises'
import { projectFiles, type Work } from '@novelive/format/model'
import { contentRefForBytes } from '../domain/assets'
import { type DomainProject, DomainProjectError } from '../domain/project'
import { isFsError } from '../fs-error'
import { effectiveDescription } from './store'
import type { StyleLibraryStore } from './types'

export async function selectWorkStyle(
	project: DomainProject,
	store: StyleLibraryStore,
	{ workId, volumeId }: { workId: string; volumeId: string },
	styleId: string,
	{
		signal,
		preserveExisting,
	}: { signal?: AbortSignal; preserveExisting?: boolean } = {},
): Promise<NonNullable<Work['styleReference']>> {
	const file = projectFiles.work(volumeId, workId)
	return project.locks.withLock(`work:${workId}`, async () => {
		const work = await project.read(file)
		if (preserveExisting && work.styleReference) return work.styleReference
		// 样本目录使用画风库生成的 ID，不能用导入元数据构造任意路径。
		if (!/^[a-f0-9]{12}$/.test(styleId))
			throw new DomainProjectError(
				'not_found',
				'所选画风不可用，请重新选择已入库画风。',
			)
		const style = await store.get(styleId).catch((error: unknown) => {
			if (
				typeof error === 'object' &&
				error &&
				'code' in error &&
				error.code === 'not_found'
			)
				throw new DomainProjectError(
					'not_found',
					'所选画风不可用，请重新选择已入库画风。',
				)
			throw error
		})
		if (style.status !== 'ready')
			throw new DomainProjectError(
				'conflict',
				'请先确认所选画风入库，或重新选择画风。',
			)
		return project.withFileRollback(signal, async (files) => {
			const samples = []
			for (const ref of style.references) {
				if (ref.origin !== 'sample' || ref.sampleStatus !== 'confirmed')
					continue
				const bytes = await readFile(
					store.referenceFilePath(styleId, ref.file),
				).catch((error: unknown) => {
					if (isFsError(error, 'ENOENT'))
						throw new DomainProjectError(
							'not_found',
							'所选画风的已确认样本缺失，请重新选择画风。',
						)
					throw error
				})
				const { contentId } = contentRefForBytes(ref.file, bytes)
				const path = `volumes/${volumeId}/works/${workId}/assets/style/samples/${contentId}.webp`
				await files.writeFile(path, bytes)
				samples.push({
					referenceId: ref.id,
					assetType: ref.assetType,
					contentRef: { contentId, path },
				})
			}
			if (!samples.length)
				throw new DomainProjectError(
					'conflict',
					'所选画风没有已确认样本，请重新选择画风。',
				)
			const styleReference = {
				styleId,
				name: style.name,
				version: style.version,
				description: effectiveDescription(style),
				negativePrompts: style.negativePrompts ?? [],
				samples,
			}
			await files.write(file, { ...work, styleReference })
			return styleReference
		})
	})
}
