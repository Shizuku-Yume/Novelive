import { createHash } from 'node:crypto'
import {
	existsSync,
	mkdirSync,
	readFileSync,
	statSync,
	writeFileSync,
} from 'node:fs'
import { mkdir, stat, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { isFsError } from './fs-error'

/**
 * 内容寻址缓存副本的共享助手（任务 08 修复轮）：生产快照的工作台候选
 * 投影（session.ts 的 workbenchDisplayCopy，sync）与 bible.get 的参考图
 * 投影（runtime.ts 的 projectReferences，async）原本各自实现同一份复制
 * 逻辑——按内容哈希命名、复制进 userData 缓存目录的 `production/` 前缀
 * 下。同一内容任意来源只写一次，产物副本不可变。
 *
 * 每次投影的记忆化是性能关键：候选快照随每个队列事件重发、设定集
 * 参考图随每次 bible.patch 触发的 bible.changed 重读——同一份图重读
 * 重哈希是每次按键数十 MB 的 IO。两个调用点共用同一种键形状：
 * `path:mtimeMs:size`——确定性路径（重画/安装/覆盖写复用同一路径）
 * 内容变了 mtime/size 就变键，旧哈希副本不会把过时图片喂给界面；
 * stat 比重读哈希 MB 级图片便宜几个数量级，记忆命中时连读都不读。
 * 参考图跨条目/作品共用时 stat 只做一次（sqlite 工程根的 mtime 粒度
 * 相同），同路径同文件永不派生出分歧的键，所以路径是唯一身份、
 * 键里不需要 workId。记忆只记成功复制：ENOENT（文件缺失）不缓存——
 * 没有文件的键没有成立依据，文件随后出现自然产生新键。
 */
export type CacheCopyMemo = Map<string, string>

/**
 * Content-addressed copy of one project-internal file, sync flavor. The
 * extension comes from the caller: candidates are always `.webp`; bible
 * references keep their source extension (`extname(path)`). Returns the
 * cache-relative file path, or undefined when the source file is missing
 * (ENOENT — callers decide whether the projection keeps the original
 * value); every other failure propagates.
 */
export function contentCopySync(
	memo: CacheCopyMemo,
	cacheDir: string,
	absolutePath: string,
	path: string,
	extension: string,
): string | undefined {
	let key: string
	try {
		const stats = statSync(absolutePath)
		key = `${path}:${stats.mtimeMs}:${stats.size}`
	} catch (error) {
		if (isFsError(error, 'ENOENT')) return undefined
		throw error
	}
	const memoized = memo.get(key)
	if (memoized) return memoized
	const bytes = readFileSync(absolutePath)
	const file = `production/${createHash('sha256').update(bytes).digest('hex')}${extension}`
	const destination = join(cacheDir, file)
	if (!existsSync(destination)) {
		mkdirSync(dirname(destination), { recursive: true })
		writeFileSync(destination, bytes)
	}
	memo.set(key, file)
	return file
}

/**
 * Async twin of contentCopySync for projections that already read through
 * `project.readFile` (the bible.get reference projection). Same key
 * semantics, same memo — the read itself is skipped on a memo hit, which
 * is the whole point.
 */
export async function contentCopy(
	memo: CacheCopyMemo,
	cacheDir: string,
	absolutePath: string,
	path: string,
	extension: string,
	readBytes: () => Promise<Buffer>,
): Promise<string | undefined> {
	let key: string
	try {
		const stats = await stat(absolutePath)
		key = `${path}:${stats.mtimeMs}:${stats.size}`
	} catch (error) {
		if (isFsError(error, 'ENOENT')) return undefined
		throw error
	}
	const memoized = memo.get(key)
	if (memoized) return memoized
	const bytes = await readBytes()
	const file = `production/${createHash('sha256').update(bytes).digest('hex')}${extension}`
	const destination = join(cacheDir, file)
	if (!existsSync(destination)) {
		await mkdir(dirname(destination), { recursive: true })
		await writeFile(destination, bytes)
	}
	memo.set(key, file)
	return file
}
