import { createHash } from 'node:crypto'
import { imageDeliveryCheckpoint } from '../../../domain/execution'
import { isStorageError } from '../../../fs-error'
import type { ArtToolsContext } from './types'

// 并行绘制可能共用同一份快照。只锁定该文件的检查与写入，避免重复替换。
export function savePaintInput(
	ctx: ArtToolsContext,
	path: string,
	bytes: Buffer,
	signal?: AbortSignal,
) {
	return ctx.project.locks.withLock(`paint-input:${path}`, async () => {
		signal?.throwIfAborted()
		if (!(await ctx.project.exists(path)))
			await ctx.project.writeFile(path, bytes, signal)
	})
}
export async function paintDelivery(
	ctx: ArtToolsContext,
	inputDir: string,
	assetId: string,
	targetRevision: number,
	resumeKey?: string,
) {
	const deliveryDir = `${inputDir}/image-delivery`
	const checkpointName = (key: string) =>
		createHash('sha256').update(key).digest('hex')
	const checkpointFiles = new Set<string>()
	const resumeFiles = new Map<number, string>()
	if (resumeKey) {
		const prefix = checkpointName(resumeKey)
		const files = (await ctx.project.exists(deliveryDir))
			? await ctx.project.listDirectory(deliveryDir)
			: []
		for (const file of files) {
			if (!file.startsWith(prefix)) continue
			const match = /^(?:\.(\d+))?\.(bytes|url)$/.exec(
				file.slice(prefix.length),
			)
			if (!match) continue
			const index = Number(match[1] ?? 0)
			const path = `${deliveryDir}/${file}`
			checkpointFiles.add(path)
			if (match[2] === 'bytes' || !resumeFiles.has(index))
				resumeFiles.set(index, path)
		}
	}
	return {
		resumeFiles,
		async save(
			requestKey: string,
			image: { bytes: Buffer } | { url: string },
			index: number,
		) {
			const name = checkpointName(requestKey)
			const path = `${deliveryDir}/${name}${index ? `.${index}` : ''}.${'bytes' in image ? 'bytes' : 'url'}`
			try {
				await savePaintInput(
					ctx,
					path,
					'bytes' in image ? image.bytes : Buffer.from(image.url),
				)
			} catch (error) {
				if (!isStorageError(error)) throw error
				// Don't discard bytes already in memory when only their temporary copy failed.
				// The actual candidate and receipt still have to commit together.
				console.warn('Could not stage image checkpoint', { code: error.code })
				return
			}
			checkpointFiles.add(path)
			imageDeliveryCheckpoint(
				ctx.project,
				ctx.workId,
				assetId,
				targetRevision,
				requestKey,
			)?.save()
		},
		async clear() {
			for (const path of checkpointFiles) {
				try {
					await ctx.project.removeFile(path)
				} catch (error) {
					console.warn('Could not remove settled image checkpoint', {
						code:
							error instanceof Error && 'code' in error
								? error.code
								: undefined,
					})
				}
			}
		},
	}
}
