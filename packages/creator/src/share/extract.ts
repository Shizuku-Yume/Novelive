import { createWriteStream } from 'node:fs'
import { mkdir, rm } from 'node:fs/promises'
import { dirname } from 'node:path'
import { pipeline } from 'node:stream/promises'
import { packageMimetype } from '@novelive/format/package'
import {
	PackageCodecError,
	type WorkPackage,
} from '@novelive/format/package/codec'
import {
	assertExtractionWriteContained,
	PackageExtractionError,
} from './containment'

// Extracts a work package into `destination` with the same contract as the
// codec's own `extractTo` (fresh destination, no `mimetype` marker,
// all-or-nothing), while verifying that every write stays inside the
// destination (F3b). The codec validates entry names lexically, but a
// tampered extraction root could otherwise redirect writes outside the
// destination through symlinks. Containment is checked both before creating
// the parent directories — so `mkdir` itself never writes through a symlink
// — and again immediately before the file write, once the whole parent
// chain exists and fully resolves.
export async function extractPackageContained(
	archive: WorkPackage,
	destination: string,
	options?: {
		/** 真实解压进度（SHR-2）：每写完一个条目按总数回调一次。 */
		onProgress?: (done: number, total: number) => void
		selectedWorkIds?: ReadonlySet<string>
		signal?: AbortSignal
	},
): Promise<void> {
	let created = false
	// 条目清单是一次性内存索引（zip 中央目录），总数真实且免费。
	const entries = [...archive.entries()].filter((path) => {
		if (path === packageMimetype.path) return false
		// Only selected works are indexed and their track hashes checked. Do not
		// extract unverified audio for skipped books in the same series.
		if (!options?.selectedWorkIds) return true
		const music = /^volumes\/[^/]+\/works\/([^/]+)\/assets\/music\//.exec(path)
		return !music || options.selectedWorkIds.has(music[1])
	})
	let done = 0
	try {
		await mkdir(destination, { mode: 0o700 })
		created = true
		options?.onProgress?.(0, entries.length)
		for (const entryPath of entries) {
			if (options?.signal?.aborted)
				throw new PackageCodecError('cancelled', '已取消')
			const output = await assertExtractionWriteContained(
				destination,
				entryPath,
			)
			await mkdir(dirname(output), { recursive: true })
			await assertExtractionWriteContained(destination, entryPath)
			// pipeline 的 signal 选项直接取消在途流：取消后以 AbortError 拒绝，
			// 由下面的 signal 检查归一成 cancelled（SHR-2 诚实取消：在途写流
			// 中止、半成品目录由 catch 整体移除）。
			const source = await archive.openEntry(entryPath)
			const target = createWriteStream(output, { flags: 'wx' })
			if (options?.signal)
				await pipeline(source, target, { signal: options.signal })
			else await pipeline(source, target)
			if (options?.signal?.aborted)
				throw new PackageCodecError('cancelled', '已取消')
			options?.onProgress?.(++done, entries.length)
		}
	} catch (cause) {
		if (created) await rm(destination, { recursive: true, force: true })
		// 在途写流被 signal 中止时 pipeline 以 AbortError 拒绝：取消是
		// 创作者的选择，归一为 cancelled 而不是写入失败。
		if (options?.signal?.aborted)
			throw new PackageCodecError('cancelled', '已取消', { cause })
		if (
			cause instanceof PackageCodecError ||
			cause instanceof PackageExtractionError
		)
			throw cause
		throw new PackageCodecError(
			'write_failed',
			'Could not extract work package',
			{ cause },
		)
	}
}
