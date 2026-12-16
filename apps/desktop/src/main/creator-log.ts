import { appendFile, mkdir, rename, rm, stat } from 'node:fs/promises'
import { dirname } from 'node:path'
import { finished } from 'node:stream/promises'
import { isFsError } from './fs-error'

export type CreatorLog = {
	/** 追加一段输出；写入串行排队，保证与轮转不乱序。 */
	write(chunk: string | Uint8Array): void
	/** 等在途的写入与轮转全部完成（测试与进程退出前调用）。 */
	flush(): Promise<void>
}

/**
 * 创作端日志落盘：创作端工具进程的全部 stdout/stderr（含进程内的
 * console.* 日志）由主进程追加到 `userData/logs/creator.log`。按大小轮转：
 * 当前文件超过 `maxBytes` 时顺移为 `creator.log.1`、`.2`……最多保留
 * `backups` 份历史文件，再开新文件继续写。落盘失败只向主进程自己的
 * stderr 报一次，绝不让日志把应用写崩。
 */
export function createCreatorLog(options: {
	file: string
	maxBytes?: number
	backups?: number
}): CreatorLog {
	const maxBytes = options.maxBytes ?? 4 * 1024 * 1024
	const backups = options.backups ?? 2
	let size: number | undefined
	let chain = Promise.resolve()

	async function rotate() {
		if (backups > 0) {
			await rm(`${options.file}.${backups}`, { force: true })
			for (let index = backups - 1; index >= 1; index -= 1)
				await rename(
					`${options.file}.${index}`,
					`${options.file}.${index + 1}`,
				).catch((error: unknown) => {
					if (!isFsError(error, 'ENOENT')) throw error
				})
			await rename(options.file, `${options.file}.1`).catch(
				(error: unknown) => {
					if (!isFsError(error, 'ENOENT')) throw error
				},
			)
		} else await rm(options.file, { force: true })
		size = 0
	}

	async function append(data: Uint8Array) {
		if (size === undefined) {
			await mkdir(dirname(options.file), { recursive: true })
			size = await stat(options.file)
				.then((entry) => entry.size)
				.catch((error: unknown) => {
					if (isFsError(error, 'ENOENT')) return 0
					throw error
				})
		}
		if (size > 0 && size + data.byteLength > maxBytes) await rotate()
		await appendFile(options.file, data)
		size += data.byteLength
	}

	return {
		write(chunk) {
			const data =
				typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : chunk
			chain = chain
				.then(() => append(data))
				.catch((error: unknown) => {
					console.error('Novelive could not write the creator log', error)
				})
		},
		async flush() {
			await chain
		},
	}
}

/**
 * 退出前排干创作端的输出管道：等每条流把已缓冲的数据全部交付（已结束
 * 的流立即返回），再 flush 日志写入队列，保证进程退出前 creator.log
 * 尾部不被截断。流上的错误在这里吞掉——index.ts 注册的 'error'
 * 监听器已经负责上报，退出路径绝不能因一条坏掉的日志流而挂住或抛错。
 */
export async function drainCreatorStreams(
	streams: readonly (NodeJS.ReadableStream | null | undefined)[],
	log: CreatorLog,
): Promise<void> {
	await Promise.all(
		streams.map(async (stream) => {
			if (!stream) return
			await finished(stream).catch(() => {})
		}),
	)
	await log.flush()
}
