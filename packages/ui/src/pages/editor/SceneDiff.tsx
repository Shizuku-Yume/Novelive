import type { WorkSettings } from '@novelive/format/model'
import { scoped } from '../../i18n'
import { describeDirective } from './directive-display'
import type { AssetLabelInfo } from './display'
import { RichText } from './RichText'
import { parseSentenceLines } from './sentence-lines'

const t = scoped('editor')

/**
 * 两段 NVS 的紧凑差异（ED-10）：按行对齐——相同的行不渲染，
 * 变化的行成对展示前/后；台词走富文本，演出指令走 describeDirective
 * 人类化，无法人类化的原始行小字灰显。历史抽屉与重写预览共用。
 */
export function SceneDiff({
	before,
	after,
	customMarks,
	assetInfo,
}: {
	before: string
	after: string
	customMarks: WorkSettings['customMarks']
	assetInfo: AssetLabelInfo
}) {
	const rows = diffRows(before, after)
	if (!rows.length)
		return <span className="editor-hunk-note">{t('（内容相同）')}</span>
	return (
		<div className="editor-history-diff">
			{rows.map((row) => (
				<span
					key={row.key}
					className="editor-history-diff-line"
					data-side={row.side}
				>
					<DiffLine
						raw={row.raw}
						customMarks={customMarks}
						assetInfo={assetInfo}
					/>
				</span>
			))}
		</div>
	)
}

function DiffLine({
	raw,
	customMarks,
	assetInfo,
}: {
	raw: string
	customMarks: WorkSettings['customMarks']
	assetInfo: AssetLabelInfo
}) {
	const sentence = parseSentenceLines(raw)[0]
	if (sentence)
		return (
			<RichText src={sentence.text} base="list" customMarks={customMarks} />
		)
	const directive = describeDirective(raw, assetInfo)
	if (directive) return <span className="editor-hunk-note">{directive}</span>
	return <span className="editor-compare-raw">{raw.trim() || ' '}</span>
}

/**
 * 简单 LCS 行对齐：输出去掉相同行后的前/后行序列。
 * 场景规模内 O(n·m) 足够快；对齐保证相同行不重复出现。
 */
function diffRows(
	before: string,
	after: string,
): { key: string; side: 'before' | 'after'; raw: string }[] {
	const a = before.split(/\r\n?|\n/)
	const b = after.split(/\r\n?|\n/)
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
	const rows: { key: string; side: 'before' | 'after'; raw: string }[] = []
	let i = 0
	let j = 0
	let ordinal = 0
	while (i < n && j < m) {
		if (a[i] === b[j]) {
			i++
			j++
		} else if ((table[i + 1]?.[j] ?? 0) >= (table[i]?.[j + 1] ?? 0)) {
			rows.push({ key: `b${ordinal++}`, side: 'before', raw: a[i] as string })
			i++
		} else {
			rows.push({ key: `a${ordinal++}`, side: 'after', raw: b[j] as string })
			j++
		}
	}
	while (i < n)
		rows.push({ key: `b${ordinal++}`, side: 'before', raw: a[i++] as string })
	while (j < m)
		rows.push({ key: `a${ordinal++}`, side: 'after', raw: b[j++] as string })
	// 空白行的增删不渲染（排版噪音）。
	return rows.filter((row) => row.raw.trim())
}
