/** 单次读取的正文字数预算：普通章节一次读完，超长章节才分页。 */
const PAGE_CHARS = 32_000

/** 从头取满一页，至少一项。 */
export function takePage<T>(items: readonly T[], size: (item: T) => number) {
	let used = 0
	let count = 0
	for (const item of items) {
		used += size(item)
		if (count > 0 && used > PAGE_CHARS) break
		count++
	}
	return items.slice(0, count)
}
