import { scoped } from '../../i18n'
import styles from './BiblePage.module.css'
import { chapterText } from './bibleHelpers'
import {
	chapterKeys,
	characterRefKeys,
	characterRefText,
	enumText,
	hiddenValueKeys,
	labelFor,
	referenceDescriptions,
	type ValueCtx,
} from './valueFormat'

const t = scoped('bible')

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
	if (Array.isArray(value)) {
		if (!value.length) return <span className={styles.muted}>{t('无')}</span>
		if (value.every(isPrimitive))
			return <ChipList items={value.map((item) => primitiveText(item, ctx))} />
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
		// id / path 是内部实现细节，任意深度一律舍弃；
		// 角色引用解析不出时整条省略，绝不渲染原始 slug
		const entries = Object.entries(value)
			.filter(([key]) => !hiddenValueKeys.has(key))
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
