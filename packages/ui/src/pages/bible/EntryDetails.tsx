import { ArrowLeftRight } from 'lucide-react'
import type { ReactNode } from 'react'
import { scoped } from '../../i18n'
import styles from './BiblePage.module.css'
import { type BibleChange, chapterText, nameOrSlug } from './bibleHelpers'
import { ChangeList } from './ChangeList'
import { OtherFields } from './OtherFields'
import { labelFor } from './valueFormat'

const t = scoped('bible')

/** 开放条目字段的类型守卫小工具：只认运行时验证过的形状 */
function asText(value: unknown): string | undefined {
	return typeof value === 'string' && value.trim() ? value : undefined
}

function asTextList(value: unknown): string[] {
	if (!Array.isArray(value)) return []
	return value.filter((item): item is string => typeof item === 'string')
}

function asDescribedList(
	value: unknown,
): { id: string; description?: string }[] {
	if (!Array.isArray(value)) return []
	const out: { id: string; description?: string }[] = []
	for (const item of value) {
		if (!item || typeof item !== 'object' || !('id' in item)) continue
		const raw = item as { id: unknown; description?: unknown }
		if (typeof raw.id !== 'string') continue
		out.push({
			id: raw.id,
			description:
				typeof raw.description === 'string' ? raw.description : undefined,
		})
	}
	return out
}

function asChangeList(value: unknown): BibleChange[] {
	if (!Array.isArray(value)) return []
	const out: BibleChange[] = []
	for (const item of value) {
		if (!item || typeof item !== 'object') continue
		const raw = item as {
			chapterId?: unknown
			field?: unknown
			value?: unknown
		}
		if (typeof raw.chapterId !== 'string' || typeof raw.field !== 'string')
			continue
		out.push({
			chapterId: raw.chapterId,
			field: raw.field,
			value:
				typeof raw.value === 'string' ? raw.value : String(raw.value ?? ''),
		} as BibleChange)
	}
	return out
}

function asAddressList(
	value: unknown,
): { speakerId?: string; name?: string }[] {
	if (!Array.isArray(value)) return []
	const out: { speakerId?: string; name?: string }[] = []
	for (const item of value) {
		if (!item || typeof item !== 'object') continue
		const raw = item as { speakerId?: unknown; name?: unknown }
		out.push({
			speakerId: typeof raw.speakerId === 'string' ? raw.speakerId : undefined,
			name: typeof raw.name === 'string' ? raw.name : undefined,
		})
	}
	return out
}

/**
 * 候选抽屉里的策展字段渲染：每类条目只展示策划相关字段，
 * 其余开放键收进折叠的「其他信息」，绝不出现内部 id。
 */
export function EntryDetails({
	kind,
	entry,
	chapterOrder,
	characters,
}: {
	kind:
		| 'character'
		| 'location'
		| 'relation'
		| 'timeline'
		| 'foreshadowing'
		| 'style'
		| 'glossary'
	entry: Record<string, unknown>
	chapterOrder?: ReadonlyMap<string, number>
	characters?: readonly { id: string; name: string }[]
}) {
	const curated: string[] = []
	const rows: ReactNode[] = []
	const characterName = (id: unknown): string => {
		if (typeof id !== 'string') return t('未命名角色')
		return characters?.find((item) => item.id === id)?.name ?? t('未命名角色')
	}
	const pushText = (key: string, value: ReactNode) => {
		curated.push(key)
		rows.push(
			<div key={key} className={styles.fieldWide}>
				<dt>{labelFor(key)}</dt>
				<dd>{value}</dd>
			</div>,
		)
	}
	const pushChapter = (key: string) => {
		const raw = entry[key]
		if (typeof raw !== 'string' || !raw) return
		pushText(key, chapterText(raw, chapterOrder))
	}
	const pushSimple = (key: string) => {
		const value = asText(entry[key])
		if (value) pushText(key, value)
	}

	if (kind === 'character') {
		pushSimple('identity')
		pushSimple('personality')
		pushSimple('speech')
		const appearanceRaw = entry.appearance
		const appearanceText =
			appearanceRaw && typeof appearanceRaw === 'object'
				? asText((appearanceRaw as { description?: unknown }).description)
				: undefined
		if (appearanceText) {
			curated.push('appearance')
			rows.push(
				<div key="appearance" className={styles.fieldWide}>
					<dt>{t('外貌')}</dt>
					<dd>{appearanceText}</dd>
				</div>,
			)
		}
		const aliases = asTextList(entry.aliases)
		if (aliases.length) {
			pushText('aliases', aliases.join(t('、')))
		}
		const addresses = asAddressList(entry.addresses)
		if (addresses.length) {
			curated.push('addresses')
			const seenAddresses = new Map<string, number>()
			rows.push(
				<div key="addresses" className={styles.fieldWide}>
					<dt>{t('称呼')}</dt>
					<dd>
						<ul className={styles.chipList}>
							{addresses.map((address) => {
								const speaker = characterName(address.speakerId)
								const base = `${speaker}-${address.name ?? ''}`
								const count = (seenAddresses.get(base) ?? 0) + 1
								seenAddresses.set(base, count)
								return (
									<li key={`${base}-${count}`} className={styles.chip}>
										{speaker}
										{' → '}
										{address.name ?? ''}
									</li>
								)
							})}
						</ul>
					</dd>
				</div>,
			)
		}
		pushChapter('firstSeenChapter')
		pushChapter('revealedChapter')
		const changes = asChangeList(entry.changes)
		if (changes.length) {
			curated.push('changes')
			rows.push(
				<div key="changes" className={styles.fieldWide}>
					<dt>{t('剧情变化')}</dt>
					<dd>
						<ChangeList changes={changes} chapterOrder={chapterOrder} />
					</dd>
				</div>,
			)
		}
	} else if (kind === 'location') {
		pushSimple('description')
		const variants = asDescribedList(entry.variants)
		if (variants.length) {
			curated.push('variants')
			rows.push(
				<div key="variants" className={styles.fieldWide}>
					<dt>{t('变体')}</dt>
					<dd>
						<ul className={styles.chipList}>
							{variants.map((variant) => (
								<li key={variant.id} className={styles.chip}>
									{nameOrSlug(variant)}
								</li>
							))}
						</ul>
					</dd>
				</div>,
			)
		}
		pushChapter('firstSeenChapter')
		pushChapter('revealedChapter')
	} else if (kind === 'relation') {
		curated.push('from', 'to')
		rows.push(
			<div key="pair" className={styles.fieldWide}>
				<dt>{t('角色')}</dt>
				<dd>
					{characterName(entry.from)}
					<ArrowLeftRight
						aria-hidden="true"
						size={13}
						strokeWidth={1.8}
						className={styles.relationIconInline}
					/>
					{characterName(entry.to)}
				</dd>
			</div>,
		)
		pushSimple('description')
		pushChapter('firstSeenChapter')
		pushChapter('revealedChapter')
	} else if (kind === 'timeline') {
		pushSimple('storyTime')
		pushSimple('event')
		pushChapter('chapterId')
	} else if (kind === 'foreshadowing') {
		pushSimple('description')
		pushChapter('plantedChapter')
		pushChapter('resolvedChapter')
	} else if (kind === 'style') {
		pushSimple('description')
		pushSimple('narration')
		const references = Array.isArray(entry.references)
			? entry.references
					.map((ref) =>
						ref && typeof ref === 'object'
							? asText((ref as { description?: unknown }).description)
							: undefined,
					)
					.filter((item): item is string => Boolean(item))
			: []
		if (references.length) {
			curated.push('references')
			const seenRefs = new Map<string, number>()
			rows.push(
				<div key="references" className={styles.fieldWide}>
					<dt>{t('参考图')}</dt>
					<dd>
						<ul className={styles.chipList}>
							{references.map((description) => {
								const count = (seenRefs.get(description) ?? 0) + 1
								seenRefs.set(description, count)
								return (
									<li key={`${description}-${count}`} className={styles.chip}>
										{description}
									</li>
								)
							})}
						</ul>
					</dd>
				</div>,
			)
		}
	} else if (kind === 'glossary') {
		if (asText(entry.original) || asText(entry.written)) {
			curated.push('original', 'written')
			rows.push(
				<div key="wording" className={styles.fieldWide}>
					<dt>{t('作品写法')}</dt>
					<dd>
						{asText(entry.original) ?? '—'}
						{' → '}
						<strong>{asText(entry.written) ?? '—'}</strong>
					</dd>
				</div>,
			)
		}
		pushSimple('pronunciation')
		pushSimple('category')
		pushSimple('note')
	}

	return (
		<>
			{rows.length > 0 && (
				<dl className={`${styles.fields} ${styles.curatedFields}`}>{rows}</dl>
			)}
			<OtherFields
				entry={entry}
				omit={[...curated, 'name', 'written', 'originalName']}
				chapterOrder={chapterOrder}
				characters={characters}
			/>
		</>
	)
}
