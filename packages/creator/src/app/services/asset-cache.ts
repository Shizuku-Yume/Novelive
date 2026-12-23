import { createHash } from 'node:crypto'
import { mkdir, stat, writeFile } from 'node:fs/promises'
import { dirname, extname, join } from 'node:path'
import type { AssetKind, DomainProject } from '../../domain'

export function inferAssetKindFromId(assetId: string): AssetKind {
	if (assetId.startsWith('cg-')) return 'cg'
	if (assetId === 'style' || assetId === 'main-visual') return 'style'
	const parts = assetId.split('/').filter(Boolean)
	if (parts.length >= 3) return 'expression'
	if (parts.length === 2) return 'character'
	return 'location'
}

/** 能按相对路径读到图片的地方：工程，或故事自己的文件夹。 */
export type ImageFiles = Pick<DomainProject, 'root' | 'exists' | 'readFile'>

export interface CrewAssetCache {
	copyProjectImageToCache(
		project: ImageFiles,
		relativePath: string,
	): Promise<string | undefined>
	clear(): void
}

/**
 * Content-addressed image cache for crew projections and asset-change events.
 * Memoizes by `(root, relativePath, mtimeMs, size)` so unchanged files skip
 * re-reading and re-hashing, while in-place overwrites naturally invalidate.
 */
export function createCrewAssetCache(cacheDir: string): CrewAssetCache {
	const cacheCopyMemo = new Map<string, string>()

	return {
		async copyProjectImageToCache(
			project: ImageFiles,
			relativePath: string,
		): Promise<string | undefined> {
			if (!relativePath) return undefined
			try {
				if (!(await project.exists(relativePath))) return undefined
				const stats = await stat(join(project.root, relativePath))
				const cacheKey = `${project.root}:${relativePath}:${stats.mtimeMs}:${stats.size}`
				const cached = cacheCopyMemo.get(cacheKey)
				if (cached) return cached
				const bytes = await project.readFile(relativePath)
				const ext = extname(relativePath) || '.webp'
				const cachePath = `crew/${createHash('sha256').update(bytes).digest('hex')}${ext}`
				const destination = join(cacheDir, cachePath)
				await mkdir(dirname(destination), { recursive: true })
				await writeFile(destination, bytes)
				cacheCopyMemo.set(cacheKey, cachePath)
				return cachePath
			} catch {
				return undefined
			}
		},

		clear(): void {
			cacheCopyMemo.clear()
		},
	}
}
