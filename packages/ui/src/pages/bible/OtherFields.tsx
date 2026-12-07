import { ChevronDown } from 'lucide-react'
import { useId, useState } from 'react'
import { Collapse } from '../../components'
import { hiddenBibleKeys } from '../../format/bible-fields'
import { scoped } from '../../i18n'
import styles from './BiblePage.module.css'
import { StructuredValue } from './StructuredValue'
import { labelFor } from './valueFormat'

const t = scoped('bible')

const otherFieldOmit: readonly string[] = [
	'id',
	'status',
	'occurrences',
	'conflict',
	'layer',
	'scope',
	'path',
]

/** 未被策展处理的开放键统一收进默认折叠的「其他信息」；未知键与内部细节永不渲染 */
export function OtherFields({
	entry,
	omit = [],
	chapterOrder,
	characters,
	workId,
}: {
	entry: Record<string, unknown>
	omit?: readonly string[]
	chapterOrder?: ReadonlyMap<string, number>
	characters?: readonly { id: string; name: string }[]
	workId?: string
}) {
	const items = Object.entries(entry).filter(
		([key, value]) =>
			value !== undefined &&
			!otherFieldOmit.includes(key) &&
			!omit.includes(key) &&
			!hiddenBibleKeys.has(key) &&
			labelFor(key) !== undefined,
	)
	if (!items.length) return null
	return (
		<OtherFieldsDisclosure
			items={items}
			chapterOrder={chapterOrder}
			characters={characters}
			workId={workId}
		/>
	)
}

function OtherFieldsDisclosure({
	items,
	chapterOrder,
	characters,
	workId,
}: {
	items: [string, unknown][]
	chapterOrder?: ReadonlyMap<string, number>
	characters?: readonly { id: string; name: string }[]
	workId?: string
}) {
	const [open, setOpen] = useState(false)
	const id = useId()
	return (
		<div className={styles.otherInfo}>
			<button
				type="button"
				className={styles.otherInfoToggle}
				aria-expanded={open}
				aria-controls={id}
				onClick={() => setOpen((value) => !value)}
			>
				<ChevronDown
					aria-hidden="true"
					size={14}
					strokeWidth={1.8}
					className="nl-chevron"
					data-open={open ? 'true' : 'false'}
				/>
				{t('其他信息')}
			</button>
			<Collapse open={open}>
				<dl id={id} className={styles.fields}>
					{items.map(([key, value]) => (
						<div
							key={key}
							className={
								Array.isArray(value) ||
								(value !== null && typeof value === 'object')
									? styles.fieldWide
									: undefined
							}
						>
							<dt>{labelFor(key)}</dt>
							<dd>
								<StructuredValue
									value={value}
									ctx={{ key, chapterOrder, characters, workId }}
								/>
							</dd>
						</div>
					))}
				</dl>
			</Collapse>
		</div>
	)
}
