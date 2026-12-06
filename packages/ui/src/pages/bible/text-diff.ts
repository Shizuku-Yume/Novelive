/**
 * 设定集冲突对比的段级文本差异：把新旧值切成 CJK 字符 / 拉丁词 / 空白
 * 片段后做 LCS，产出带 same/added/removed 标记的片段序列，供并排对比
 * 高亮改动区间。无外部依赖，输入是已经格式化好的展示文本。
 */

export type DiffSegment = {
	kind: 'same' | 'added' | 'removed'
	text: string
}

/* 片段化：CJK 逐字（中文改动粒度到字），拉丁字母数字聚成词，
   空白与标点各自成片——高亮不会把整行涂掉。 */
function tokenize(text: string): string[] {
	const tokens: string[] = []
	const pattern =
		/[\u4e00-\u9fff\u3400-\u4dbf]|[a-zA-Z0-9]+|\s+|[^\s\u4e00-\u9fff\u3400-\u4dbfa-zA-Z0-9]/g
	const matches = text.match(pattern)
	return matches ?? tokens
}

/** LCS 对齐两个片段序列，产出统一编辑序列（same 两边一致，added 只在新值，removed 只在原值） */
export function diffText(before: string, after: string): DiffSegment[] {
	const a = tokenize(before)
	const b = tokenize(after)
	if (!a.length && !b.length) return []
	if (!a.length) return after ? [{ kind: 'added', text: after }] : []
	if (!b.length) return before ? [{ kind: 'removed', text: before }] : []

	// 标准 LCS 动态规划；设定字段文本最多数百片段，O(n·m) 足够快。
	const rows = a.length
	const cols = b.length
	const table: Uint32Array[] = Array.from({ length: rows + 1 }, () => {
		const row = new Uint32Array(cols + 1)
		return row
	})
	for (let i = rows - 1; i >= 0; i -= 1) {
		for (let j = cols - 1; j >= 0; j -= 1) {
			table[i][j] =
				a[i] === b[j]
					? table[i + 1][j + 1] + 1
					: Math.max(table[i + 1][j], table[i][j + 1])
		}
	}

	const segments: DiffSegment[] = []
	const push = (kind: DiffSegment['kind'], text: string) => {
		if (!text) return
		const last = segments[segments.length - 1]
		if (last && last.kind === kind) last.text += text
		else segments.push({ kind, text })
	}
	let i = 0
	let j = 0
	while (i < rows && j < cols) {
		if (a[i] === b[j]) {
			push('same', a[i])
			i += 1
			j += 1
		} else if (table[i + 1][j] >= table[i][j + 1]) {
			push('removed', a[i])
			i += 1
		} else {
			push('added', b[j])
			j += 1
		}
	}
	while (i < rows) {
		push('removed', a[i])
		i += 1
	}
	while (j < cols) {
		push('added', b[j])
		j += 1
	}
	return segments
}

/** 取一侧视图：original 只保留 same+removed，revised 只保留 same+added */
export function diffSide(
	segments: readonly DiffSegment[],
	side: 'original' | 'revised',
): DiffSegment[] {
	return segments
		.filter((segment) =>
			side === 'original'
				? segment.kind !== 'added'
				: segment.kind !== 'removed',
		)
		.map((segment) => ({ ...segment }))
}
