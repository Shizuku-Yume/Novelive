import { realpath } from 'node:fs/promises'
import { resolve, sep } from 'node:path'
import { isFsError } from './fs-error'

/**
 * 路径围栏（novelive:reveal 的安全边界）：渲染进程只应揭示工程目录
 * 内的文件。解析后的目标必须等于根或落在根加目录分隔符之下——
 * 裸 startsWith 没有分隔符边界，`/tmp/proj` 会错误放行
 * `../proj2/secret`（解析为 `/tmp/proj2/secret`，仍以 `/tmp/proj` 开头）。
 * 根与目标都过 realpath：工程内的符号链接（如 `bible/x.json` 指向
 * 工程外文件）解析后越界同样拒绝。目标不存在时 realpath 退化为
 * 拼合路径的字面解析——不存在的文件没有链接可跳，边界检查仍然成立。
 */
export async function resolveRevealPath(
	root: string,
	relative: string,
): Promise<string | undefined> {
	const rootReal = await realpath(root).catch((error: unknown) => {
		if (isFsError(error, 'ENOENT')) return resolve(root)
		throw error
	})
	const base = rootReal.endsWith(sep) ? rootReal.slice(0, -1) : rootReal
	const candidate = resolve(base, relative)
	const targetReal = await realpath(candidate).catch((error: unknown) => {
		if (isFsError(error, 'ENOENT')) return candidate
		throw error
	})
	if (targetReal !== base && !targetReal.startsWith(base + sep))
		return undefined
	return targetReal
}
