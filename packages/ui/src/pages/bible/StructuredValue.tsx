import { useState } from 'react'
import { SourceParagraphPopover } from '../../components'
import { hiddenBibleKeys, isSourceRef } from '../../format/bible-fields'
import { scoped } from '../../i18n'
import styles from './BiblePage.module.css'
import { chapterText, occurrenceText } from './bibleHelpers'
import {
	chapterKeys,
	characterRefKeys,
	characterRefText,
	enumText,
	labelFor,
	referenceDescriptions,
	type ValueCtx,
} from './valueFormat'

const t = scoped('bible')

type SourceRef = { chapterId: string; paragraphId: string; quote?: string }

/**
 * 出处引用芯片：`第 N 章 · 第 M 段`。
 * ctx.workId 存在时可点击开原文浮层；否则为静态徽章（SSR / 无作品上下文）。
 */
function SourceRefChip({
	refValue,
	ctx,
}: {
	refValue: SourceRef
	ctx?: ValueCtx
}) {
	const [open, setOpen] = useState(false)
	const [anchor, setAnchor] = useState<HTMLElement | null>(null)
	const label = occurrenceText(
		refValue.chapterId,
		refValue.paragraphId,
		ctx?.chapterOrder,
	)
	if (!ctx?.workId) return <span className={styles.chip}>{label}</span>
	return (
		<>
			<button
				type="button"
				className={styles.chip}
				onClick={(event) => {
					setAnchor(event.currentTarget)
					setOpen(true)
				}}
			>
				{label}
			</button>
			{open ? (
				<SourceParagraphPopover
					workId={ctx.workId}
					chapterId={refValue.chapterId}
					paragraphId={refValue.paragraphId}
					fallbackQuote={refValue.quote}
					open
					onClose={() => setOpen(false)}
					anchorEl={anchor}
				/>
			) : null}
		</>
	)
}

function isPrimitive(
	value: unknown,
): value is string | number | boolean | null | undefined {
	return (
		value === null ||
		value === undefined ||
		typeof value === 'string' ||
		typeof value === 'number' ||
		typeof value === 'boolean'
	)
}

function primitiveText(
	value: string | number | boolean | null | undefined,
	ctx?: ValueCtx,
): string {
	if (typeof value === 'boolean') return value ? t('是') : t('否')
	if (value === null || value === undefined) return t('未设置')
	if (typeof value === 'string' && ctx?.key && chapterKeys.has(ctx.key))
		return chapterText(value, ctx.chapterOrder) || value
	if (typeof value === 'string') {
		const mapped = enumText(value, ctx)
		if (mapped) return mapped
		if (ctx?.key && characterRefKeys.has(ctx.key))
			return characterRefText(value, ctx) ?? t('未命名角色')
	}
	return String(value)
}

function ChipList({ items }: { items: readonly string[] }) {
	const seen = new Map<string, number>()
	return (
		<ul className={styles.chipList}>
			{items.map((text) => {
				const count = (seen.get(text) ?? 0) + 1
				seen.set(text, count)
				return (
					<li key={`${text}-${count}`} className={styles.chip}>
						{text}
					</li>
				)
			})}
		</ul>
	)
}

export function StructuredValue({
	value,
	ctx,
}: {
	value: unknown
	ctx?: ValueCtx
}) {
	if (typeof value === 'boolean') return <>{value ? t('是') : t('否')}</>
	if (value === undefined || value === null)
		return <span className={styles.muted}>{t('未设置')}</span>
	if (typeof value === 'string' && ctx?.key && chapterKeys.has(ctx.key))
		return <>{chapterText(value, ctx.chapterOrder) || value}</>
	if (typeof value === 'string') {
		const mapped = enumText(value, ctx)
		if (mapped) return <>{mapped}</>
		if (ctx?.key && characterRefKeys.has(ctx.key))
			return <>{characterRefText(value, ctx) ?? t('未命名角色')}</>
	}
	if (ctx?.key === 'references') {
		// 参考图只展示描述：path 是内部实现细节，绝不上屏
		const descriptions = referenceDescriptions(value)
		if (descriptions)
			return descriptions.length ? (
				<ChipList items={descriptions} />
			) : (
				<span className={styles.muted}>{t('无')}</span>
			)
	}
	// 出处引用对象渲染为「第 N 章 · 第 M 段」徽章，先于通用对象键值处理
	if (isSourceRef(value)) return <SourceRefChip refValue={value} ctx={ctx} />
	if (Array.isArray(value)) {
		if (!value.length) return <span className={styles.muted}>{t('无')}</span>
		if (value.every(isPrimitive))
			return <ChipList items={value.map((item) => primitiveText(item, ctx))} />
		// 出处引用列表：一排引用徽章（可点开原文浮层），不是对象子卡片
		if (value.every(isSourceRef))
			return (
				<ul className={styles.chipList}>
					{value.map((item) => (
						<li key={`${item.chapterId}/${item.paragraphId}`}>
							<SourceRefChip refValue={item} ctx={ctx} />
						</li>
					))}
				</ul>
			)
		const seenObjects = new Map<string, number>()
		return (
			<ul className={styles.objectList}>
				{value.map((item) => {
					const raw = JSON.stringify(item) ?? 'item'
					const count = (seenObjects.get(raw) ?? 0) + 1
					seenObjects.set(raw, count)
					return (
						<li key={`${raw}-${count}`} className={styles.subCard}>
							<StructuredValue value={item} ctx={ctx} />
						</li>
					)
				})}
			</ul>
		)
	}
	if (typeof value === 'object') {
		// 内部实现细节与未知键一律整行舍弃；
		// 角色引用解析不出时整条省略，绝不渲染原始 slug
		const entries = Object.entries(value)
			.filter(([key]) => !hiddenBibleKeys.has(key))
			.filter(([key]) => labelFor(key) !== undefined)
			.filter(
				([key, item]) =>
					!(
						characterRefKeys.has(key) &&
						typeof item === 'string' &&
						!characterRefText(item, { ...ctx, key })
					),
			)
		if (!entries.length) return <span className={styles.muted}>{t('无')}</span>
		return (
			<dl className={styles.subFields}>
				{entries.map(([key, item]) => (
					<div key={key} className={styles.subFieldItem}>
						<dt>{labelFor(key)}</dt>
						<dd>
							<StructuredValue value={item} ctx={{ ...ctx, key }} />
						</dd>
					</div>
				))}
			</dl>
		)
	}
	return <>{String(value)}</>
}
