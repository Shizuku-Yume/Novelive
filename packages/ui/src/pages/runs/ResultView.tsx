import {
	bibleEnumLabel,
	bibleFieldLabel,
	hiddenBibleKeys,
	isSourceRef,
} from '../../format/bible-fields'
import { formatChapterLabel } from '../../format/chapter'
import { scoped } from '../../i18n'
import styles from './Runs.module.css'

const t = scoped('runs')

/**
 * 通用结构化结果视图：未知操作的 result 按 字段标签 + 值 递归渲染，
 * 绝不渲染原始 JSON。内部实现字段（id/hash/path 键）整条舍弃；
 * 字段名只渲染词典（bibleFieldLabel）认识的键，未登记的机器键
 * （colorMode / characterId / xmin 等）整行省略，绝不以原文 humanize 上屏。
 */

function primitiveText(value: string | number | boolean | null): string {
	if (value === null) return t('无')
	if (typeof value === 'boolean') return value ? t('是') : t('否')
	return String(value)
}

/** 章节出处引用的紧凑展示：`{ chapterId, paragraphId, quote? }` → 「第 N 章 · 段落」。 */
function sourceRefText(ref: {
	chapterId: string
	paragraphId: string
	quote?: string
}): string {
	const chapter = ref.chapterId.replace(/^ch0*(\d+)$/, '$1')
	const paragraph = ref.paragraphId.replace(/^p0*(\d+)$/, '$1')
	const chapterLabel = /^\d+$/.test(chapter)
		? formatChapterLabel({ index: Number(chapter) })
		: ref.chapterId
	return `${chapterLabel} · ${t('段落 {{index}}', { index: paragraph })}`
}

export function StructuredResult({
	value,
	name,
	depth = 0,
}: {
	value: unknown
	name?: string
	depth?: number
}) {
	if (
		value === null ||
		value === undefined ||
		typeof value === 'string' ||
		typeof value === 'number' ||
		typeof value === 'boolean'
	) {
		if (value === undefined) return null
		const text =
			typeof value === 'string' && name
				? (bibleEnumLabel(name, value) ?? value)
				: primitiveText(value)
		if (!text.trim()) return null
		return (
			<div className={styles.promptFact}>
				{name ? <dt>{name}</dt> : null}
				<dd className={depth === 0 ? styles.scriptText : undefined}>{text}</dd>
			</div>
		)
	}
	// 出处引用：{ chapterId, paragraphId, quote? } 对象不展开成键值对，
	// 渲染成一行紧凑引用章/段标注。
	if (isSourceRef(value)) {
		return (
			<div className={styles.promptFact}>
				{name ? <dt>{name}</dt> : null}
				<dd>{sourceRefText(value)}</dd>
			</div>
		)
	}
	if (Array.isArray(value)) {
		if (value.length === 0) return null
		const allPrimitive = value.every(
			(item) =>
				item === null ||
				typeof item === 'string' ||
				typeof item === 'number' ||
				typeof item === 'boolean',
		)
		if (allPrimitive)
			return (
				<div className={styles.promptFact}>
					{name ? <dt>{name}</dt> : null}
					<dd>
						{value
							.map((item) =>
								typeof item === 'string' && name
									? (bibleEnumLabel(name, item) ?? item)
									: primitiveText(item),
							)
							.filter((text) => text.trim())
							.join(t('；'))}
					</dd>
				</div>
			)
		// 数组里全是出处引用：合成一段紧凑的引用列表。
		if (value.every((item) => isSourceRef(item)))
			return (
				<div className={styles.promptFact}>
					{name ? <dt>{name}</dt> : null}
					<dd>{value.map((item) => sourceRefText(item)).join(t('；'))}</dd>
				</div>
			)
		return (
			<div className={styles.promptFact}>
				{name ? <dt>{name}</dt> : null}
				<dd>
					<ul className={styles.findingList}>
						{value.map((item, index) => (
							// 结构化结果数组没有稳定 id：内容是纯数据，按序渲染不交互，
							// index 键在这里没有重排风险。
							// biome-ignore lint/suspicious/noArrayIndexKey: 数据无身份键
							<li key={index} className={styles.finding}>
								<StructuredResult value={item} depth={depth + 1} />
							</li>
						))}
					</ul>
				</dd>
			</div>
		)
	}
	if (typeof value === 'object') {
		// 只渲染词典认识的字段：hiddenBibleKeys 任意深度舍弃；
		// 顶层其余键要有 bibleFieldLabel 的中文标签才进入视图。
		const entries = Object.entries(value).flatMap(([key, item]) => {
			if (hiddenBibleKeys.has(key) || item === undefined) return []
			if (depth === 0) {
				const label = bibleFieldLabel(key)
				if (!label) return []
				return [[label, item] as const]
			}
			const label = bibleFieldLabel(key) ?? key
			return [[label, item] as const]
		})
		if (entries.length === 0) return null
		return (
			<dl className={styles.promptFacts}>
				{entries.map(([label, item]) => (
					<StructuredResult
						key={label}
						value={item}
						name={label}
						depth={depth + 1}
					/>
				))}
			</dl>
		)
	}
	return null
}
