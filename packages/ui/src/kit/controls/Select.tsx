import { ChevronDown } from 'lucide-react'
import type { CSSProperties, SelectHTMLAttributes } from 'react'
import compact from './CompactSelect.module.css'
import styles from './Select.module.css'

export type SelectOption<T extends string> = {
	value: T
	label: string
	group?: string
	disabled?: boolean
}

function renderOptions<T extends string>(options: SelectOption<T>[]) {
	if (!options.some((option) => option.group)) {
		return options.map((option) => (
			<option
				key={option.value}
				value={option.value}
				disabled={option.disabled}
			>
				{option.label}
			</option>
		))
	}
	const ungrouped: SelectOption<T>[] = []
	const groups = new Map<string, SelectOption<T>[]>()
	for (const option of options) {
		if (!option.group) {
			ungrouped.push(option)
		} else {
			const bucket = groups.get(option.group)
			if (bucket) bucket.push(option)
			else groups.set(option.group, [option])
		}
	}
	return (
		<>
			{ungrouped.map((option) => (
				<option
					key={option.value}
					value={option.value}
					disabled={option.disabled}
				>
					{option.label}
				</option>
			))}
			{[...groups.entries()].map(([group, items]) => (
				<optgroup key={group} label={group}>
					{items.map((option) => (
						<option
							key={option.value}
							value={option.value}
							disabled={option.disabled}
						>
							{option.label}
						</option>
					))}
				</optgroup>
			))}
		</>
	)
}

function SelectChevron({ size }: { size: number }) {
	return (
		<ChevronDown
			className={styles.chevron}
			size={size}
			strokeWidth={1.8}
			aria-hidden="true"
		/>
	)
}

export function Select<T extends string = string>({
	value,
	onChange,
	options,
	disabled,
	className,
	style,
	...rest
}: Omit<
	SelectHTMLAttributes<HTMLSelectElement>,
	'value' | 'onChange' | 'style' | 'className'
> & {
	value: T
	onChange: (v: T) => void
	options: SelectOption<T>[]
	className?: string
	style?: CSSProperties
}) {
	return (
		<span
			className={[styles.selectShell, className].filter(Boolean).join(' ')}
			style={style}
		>
			<select
				{...rest}
				className={[styles.select, styles.picker].join(' ')}
				value={value}
				disabled={disabled}
				onChange={(event) => onChange(event.target.value as T)}
			>
				{renderOptions(options)}
			</select>
			<SelectChevron size={16} />
		</span>
	)
}

/** 紧凑下拉（设置行右侧控件） */
export function CompactSelect<T extends string = string>({
	value,
	onChange,
	options,
	disabled,
	className,
	style,
	...rest
}: Omit<
	SelectHTMLAttributes<HTMLSelectElement>,
	'value' | 'onChange' | 'style' | 'className'
> & {
	value: T
	onChange: (v: T) => void
	options: SelectOption<T>[]
	className?: string
	style?: CSSProperties
}) {
	return (
		<span
			className={[compact.compactSelectShell, className]
				.filter(Boolean)
				.join(' ')}
			style={style}
		>
			<select
				{...rest}
				className={[compact.compactSelect, styles.picker].join(' ')}
				value={value}
				disabled={disabled}
				onChange={(event) => onChange(event.target.value as T)}
			>
				{renderOptions(options)}
			</select>
			<SelectChevron size={13} />
		</span>
	)
}
