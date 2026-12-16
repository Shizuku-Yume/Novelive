import { addAbortListener } from 'node:events'
import { createWriteStream } from 'node:fs'
import { mkdtemp, rename, rm } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { type PassThrough, Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { ZipFile } from 'yazl'
import type { Work } from '../../model'
import { packageMimetype } from '../contract'
import { versionedDocument } from '../migrations'
import { checkPackageDocument, parseJson } from './documents'
import { PackageCodecError } from './error'
import { PackagePaths } from './paths'
export type PackageWork = { volumeId: string; work: Work }
export type PackageExportOptions = {
	entries: readonly { path: string; data: Buffer }[]
	works: readonly PackageWork[]
	destination: string
	signal?: AbortSignal
	onProgress?: (done: number, total: number) => void
}
export async function exportPackage(
	options: PackageExportOptions,
): Promise<readonly PackageWork[]> {
	const { works, entries } = options
	const paths = new PackagePaths()
	const zip = new ZipFile()
	const output = zip.outputStream as PassThrough
	const stop = new AbortController()
	zip.on('error', (error) => output.destroy(error))
	let stage: string | undefined
	// 创作者取消（SHR-1）：外部 signal 中止与写盘失败走同一个 stop 通道，
	// 但取消是创作者的选择，必须以 cancelled 上报而不是 write_failed。
	const cancel = () => stop.abort(new PackageCodecError('cancelled', '已取消'))
	if (options.signal?.aborted) cancel()
	else options.signal?.addEventListener('abort', cancel, { once: true })
	try {
		stage = await mkdtemp(
			join(dirname(options.destination), '.novelive-export-'),
		)
		const temporary = join(stage, 'package')
		const written = pipeline(output, createWriteStream(temporary))
		// Observe output failures while the selection is still being enumerated.
		void written.catch((error) => stop.abort(error))
		zip.addBuffer(Buffer.from(packageMimetype.content), packageMimetype.path, {
			compress: false,
		})
		try {
			const total = entries.length + 1
			let done = 0
			options.onProgress?.(done, total)
			done += 1 // mimetype 已在 zip 队列中
			options.onProgress?.(done, total)
			for (const { path, data } of entries) {
				stop.signal.throwIfAborted()
				const { compression } = paths.add(path)
				const compress = compression === 'deflate'
				if (path.endsWith('.json'))
					checkPackageDocument(
						path,
						versionedDocument(
							path,
							parseJson(path, data),
							path.endsWith('/work.json'),
						),
					)
				// Wait for yazl to start this entry before staging the next one.
				const { promise, resolve, reject } = Promise.withResolvers<void>()
				using _abort = addAbortListener(stop.signal, () =>
					reject(stop.signal.reason),
				)
				zip.addReadStreamLazy(path, { compress, size: data.length }, (open) => {
					const stream = Readable.from(data, { signal: stop.signal })
					stream.on('error', (error) => output.destroy(error))
					open(null, stream)
					resolve()
					options.onProgress?.(++done, total)
				})
				await promise
			}
			zip.end()
			await written
		} catch (error) {
			stop.abort(error)
			output.destroy()
			// 主错误沿 throw error 传播。written 是与主错误同源的输出管道结果：
			// 输出流已销毁，它必然拒绝，但仍需 await 掉以免成为未处理的拒绝；
			// 若它拒绝的原因不是已传播的主错误，说明输出管道有独立故障，一并抛出。
			try {
				await written
			} catch (writtenError) {
				if (writtenError !== error) throw writtenError
			}
			throw error
		}
		stop.signal.throwIfAborted()
		await rename(temporary, options.destination)
		return works
	} catch (cause) {
		if (cause instanceof PackageCodecError) throw cause
		// 取消是创作者的选择（SHR-1）：中止信号已触发时，无论底层流以
		// 哪种中止错误拒绝，都按 cancelled 上报而不是 write_failed。
		if (options.signal?.aborted)
			throw new PackageCodecError('cancelled', '已取消', { cause })
		throw new PackageCodecError(
			'write_failed',
			'Could not export work package',
			{
				cause,
			},
		)
	} finally {
		options.signal?.removeEventListener('abort', cancel)
		if (stage) await rm(stage, { recursive: true, force: true })
	}
}
