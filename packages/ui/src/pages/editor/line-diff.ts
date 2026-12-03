import type { EditorLineEdit } from './types'

/**
 * 把草稿与已保存场景对齐，推导一批原子行编辑
 * （文本替换 / 插入 / 删除 / 移动），供 `editor.editLines` 一次保存。
 *
 * 对齐规则：
 * - 带 ` #xxxx` 的行以 id 为身份（内容可改、可移动、可删除）；
 * - 不带 id 的非空行以整行内容为身份（演出指令、scene/source 头
 *   不允许改动——改了 blocked，调用方提示用户撤销那处改动）；
 * - 空行不参与对齐（排版自由，多insert少空行都不阻塞）。
 *
 * blocked 非空时 edits 为空：草稿含有无法表达的改动。
 */
export function diffSceneEdits(
	savedNvs: string,
	draftNvs: string,
	options?: { excludeMoves?: boolean },
): { edits: EditorLineEdit[]; blocked: boolean } {
	const splitLines = (nvs: string) => nvs.split(/\r\n?|\n/)
	const saved = splitLines(savedNvs)
	const draft = splitLines(draftNvs)
	const idSuffix = / #([0-9a-f]{4})\s*$/
	const idOf = (raw: string) => idSuffix.exec(raw)?.[1]

	// —— 1. 身份对齐 ——
	// key: id 行 → `id:<xxxx>`；非 id 非空行 → 整行；空行不参与。
	const keyOf = (raw: string) => {
		const id = idOf(raw)
		if (id !== undefined) return `id:${id}`
		const trimmed = raw.trim()
		return trimmed ? `raw:${trimmed}` : null
	}
	const entries = (lines: string[]): (Row | null)[] =>
		lines.map((raw, index) => {
			const key = keyOf(raw)
			if (key === null) return null
			return { index, key, raw, id: idOf(raw) }
		})
	const a = entries(saved).filter((row): row is Row => row !== null)
	const b = entries(draft).filter((row): row is Row => row !== null)

	// draft 中 id 重复 → 无法表达。
	{
		const seen = new Set<string>()
		for (const row of b) {
			if (row.id === undefined) continue
			if (seen.has(row.id)) return { edits: [], blocked: true }
			seen.add(row.id)
		}
	}

	const pairs = alignLCS(
		a.map((row) => row.key),
		b.map((row) => row.key),
	)
	const matchedA = new Set(pairs.map(([i]) => i))
	const matchedB = new Set(pairs.map(([, j]) => j))

	// —— 2. 文本替换 / 结构改动检查 ——
	const edits: EditorLineEdit[] = []
	for (const [i, j] of pairs) {
		const from = a[i]
		const to = b[j]
		if (!from || !to) continue
		if (from.raw === to.raw) continue
		if (from.id === undefined) return { edits: [], blocked: true } // 非 id 行不许改
		if (to.id !== from.id) return { edits: [], blocked: true } // id 不许改
		edits.push({
			kind: 'text',
			lineId: from.id,
			previous: from.raw.trim(),
			next: to.raw.trim(),
		})
	}

	// —— 3. 删除与移动 ——
	// saved 中未匹配的 id 行：若仍存在于 draft（乱序而未进 LCS）是移动，
	// 否则是删除。saved 中未匹配的非 id 行 → 结构被破坏，blocked。
	const movedIds = new Set<string>()
	for (const [i, row] of a.entries()) {
		if (matchedA.has(i)) continue
		if (row.id === undefined) return { edits: [], blocked: true }
		if (b.some((candidate) => candidate.id === row.id)) movedIds.add(row.id)
		else edits.push({ kind: 'delete', lineId: row.id })
	}
	const deletedIds = new Set(
		edits.filter((e) => e.kind === 'delete').map((e) => e.lineId),
	)

	// —— 4. 插入 ——
	// draft 中未匹配的非空行必须是可插入的文本行且不带 id。
	const insertions: { raw: string; afterLineId: string | null }[] = []
	for (const [j, row] of b.entries()) {
		if (matchedB.has(j)) continue
		if (row.id !== undefined) {
			// 带 id 但无法匹配：不是移动（移动已在上面识别）——未知 id。
			if (!movedIds.has(row.id)) return { edits: [], blocked: true }
			continue
		}
		if (!insertableText(row.raw)) return { edits: [], blocked: true }
		// 锚：draft 中该行上方最近一个「保存后仍存在」的 id 行。
		insertions.push({
			raw: row.raw.trim(),
			afterLineId: anchorAbove(b, j, deletedIds),
		})
	}

	// —— 5. 移动（ED-3）：锚定在静态骨架上，逆序发射。——
	// 每个移动行锚到草稿中它上方最近的「静态」id 行（既没移动也没
	// 删除）——静态行在编辑批里保持不动，锚永远有效。发射顺序是反的：
	// 同一锚下的多个移动，先发草稿里靠下的，再发靠上的；后端逐条把
	// 移动行落到锚后，后发压先发，最终靠上的在上——与草稿严格一致。
	// （逐行发射而非 block：移动行不必在源文本里相邻，block 合同要求
	// 相邻且按源顺序——交换两个相邻句子时两条移动互为对方的目标位，
	// 逐行逆序发射恰好天然覆盖。）
	// excludeMoves（「采用我的版本」冲突解决）：移动行在 saved 里就
	// 是乱序（未进 LCS）的，说明乱序至少部分来自外部写入者——重排在
	// 对比视图里不可见（相同行两两配对），静默回退别人的排序不公平，
	// 这一类移动整体不发；创作者自己刚做的移动（saved 里顺序未乱，
	// 只是相对草稿被插入/删除挤偏）照常发出。
	const excludeMoves = options?.excludeMoves ?? false
	const excluded = new Set<string>()
	if (excludeMoves)
		for (const [i, row] of a.entries())
			if (!matchedA.has(i) && row.id !== undefined && movedIds.has(row.id))
				excluded.add(row.id)
	{
		const pending: {
			anchor: string | null
			lineId: string
			at: number
		}[] = []
		for (const [at, row] of b.entries()) {
			if (row.id === undefined || !movedIds.has(row.id)) continue
			if (excluded.has(row.id)) continue
			let anchor: string | null = null
			for (let back = at - 1; back >= 0; back--) {
				const above = b[back]
				if (!above || above.id === undefined) continue
				if (movedIds.has(above.id) || deletedIds.has(above.id)) continue
				anchor = above.id
				break
			}
			pending.push({ anchor, lineId: row.id, at })
		}
		// 逆序（草稿位置从后往前）：同锚移动逐条落到锚后，后发压先发，
		// 草稿里靠上的行最后落锚，停在最上面。
		for (const move of [...pending].reverse())
			edits.push({
				kind: 'move',
				lineId: move.lineId,
				afterLineId: move.anchor,
				block: [move.lineId],
			})
	}

	// 插入追加在最后；同一锚的多行插入按「逆序」发射，后端逐条
	// 应用到锚后，最终顺序与草稿一致。
	const grouped = new Map<string | null, string[]>()
	for (const { raw, afterLineId } of insertions) {
		// 锚被删除时退化为场景顶部。
		const anchor =
			afterLineId !== null && deletedIds.has(afterLineId) ? null : afterLineId
		const list = grouped.get(anchor) ?? []
		list.push(raw)
		grouped.set(anchor, list)
	}
	for (const [afterLineId, raws] of grouped)
		for (const raw of [...raws].reverse())
			edits.push({ kind: 'insert', afterLineId, lineId: '', text: raw })

	return { edits, blocked: false }
}

/** 可插入的文本行：台词/旁白/字幕/等待，不带 id、不带换行。 */
function insertableText(raw: string): boolean {
	const trimmed = raw.trim()
	if (!trimmed || /[\r\n]/.test(raw)) return false
	if (trimmed.startsWith('@caption') || trimmed.startsWith('@wait')) return true
	if (trimmed.startsWith('@')) return false
	if (/^(?:scene|source)(?:\s|$)/.test(trimmed)) return false
	return /^(?:[a-z0-9][a-z0-9_-]*(?:\s+\(inner\))?(?:\s+as\s+[^:]+?)?)?:(?: |\t)?/.test(
		trimmed,
	)
}

type Row = {
	index: number
	key: string
	raw: string
	id: string | undefined
}

/** draft 中 index 上方最近的「未被删除」的 id 行；没有则 null（场景顶部）。 */
function anchorAbove(
	rows: Row[],
	index: number,
	deletedIds: ReadonlySet<string>,
): string | null {
	for (let k = index - 1; k >= 0; k--) {
		const above = rows[k]
		if (!above || above.id === undefined) continue
		if (deletedIds.has(above.id)) continue
		return above.id
	}
	return null
}

/** 行数在场景规模内，O(n·m) LCS 足够快且严格保序。 */
function alignLCS(a: string[], b: string[]): [number, number][] {
	const n = a.length
	const m = b.length
	const table: number[][] = Array.from({ length: n + 1 }, () =>
		new Array<number>(m + 1).fill(0),
	)
	for (let i = n - 1; i >= 0; i--)
		for (let j = m - 1; j >= 0; j--) {
			const down = table[i + 1]?.[j] ?? 0
			const right = table[i]?.[j + 1] ?? 0
			const diag = table[i + 1]?.[j + 1] ?? 0
			const row = table[i]
			if (row) row[j] = a[i] === b[j] ? diag + 1 : Math.max(down, right)
		}
	const out: [number, number][] = []
	let i = 0
	let j = 0
	while (i < n && j < m) {
		if (a[i] === b[j]) {
			out.push([i, j])
			i++
			j++
		} else if ((table[i + 1]?.[j] ?? 0) >= (table[i]?.[j + 1] ?? 0)) i++
		else j++
	}
	return out
}
