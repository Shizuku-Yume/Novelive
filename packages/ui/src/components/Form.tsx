import { ChevronDown, Eye, EyeOff } from 'lucide-react'
import type {
	ComponentProps,
	CSSProperties,
	InputHTMLAttributes,
	ReactNode,
	SelectHTMLAttributes,
	TextareaHTMLAttributes,
} from 'react'
import { useRef } from 'react'
import { scoped } from '../i18n'
import { IconButton } from './Button'
import { SectionLabel } from './Card'
import styles from './Form.module.css'
import { OverlayScrollbar } from './ScrollArea'
import { Tabs, tabPanel } from './Tabs'

export { SectionLabel, Tabs, tabPanel }

const t = scoped('components')

export function Field({
	label,
	children,
	hint,
	htmlFor,
	className,
}: {
	label: string
	children: ReactNode
	hint?: string
	htmlFor?: string
	className?: string
}) {
	return (
		<label
			htmlFor={htmlFor}
			className={[styles.field, className].filter(Boolean).join(' ')}
		>
			<span className={`label-caps label-caps-zh ${styles.fieldLabel}`}>
				{label}
			</span>
			{children}
			{hint ? <span className={styles.hint}>{hint}</span> : null}
		</label>
	)
}

export function TextInput({
	value,
	onChange,
	type = 'text',
	className,
	style,
	disabled,
	...rest
}: Omit<
	InputHTMLAttributes<HTMLInputElement>,
	'value' | 'onChange' | 'type'
> & {
	value: string
	onChange?: (v: string) => void
	type?: 'text' | 'password' | 'search' | 'url' | 'email' | 'number' | 'date'
}) {
	return (
		<input
			{...rest}
			className={['nl-input', styles.input, className]
				.filter(Boolean)
				.join(' ')}
			type={type}
			style={style}
			value={value}
			disabled={disabled}
			onChange={(event) => onChange?.(event.target.value)}
		/>
	)
}

/** 带显示/隐藏切换的密码输入；显隐状态由调用方持有，便于按需取回已保存的值 */
export function PasswordInput({
	visible,
	onVisibleChange,
	toggleDisabled,
	className,
	...rest
}: Omit<ComponentProps<typeof TextInput>, 'type'> & {
	visible: boolean
	onVisibleChange: (visible: boolean) => void
	toggleDisabled?: boolean
}) {
	return (
		<span className={styles.secretShell}>
			<TextInput
				{...rest}
				type={visible ? 'text' : 'password'}
				className={[styles.secretInput, className].filter(Boolean).join(' ')}
			/>
			<IconButton
				className={styles.secretToggle}
				icon={visible ? EyeOff : Eye}
				label={visible ? t('隐藏') : t('显示')}
				size={28}
				aria-pressed={visible}
				disabled={toggleDisabled || rest.disabled}
				onClick={() => onVisibleChange(!visible)}
			/>
		</span>
	)
}

/**
 * 多行输入：高度随内容增长（`rows` 是最小行数，`maxRows` 是上限），超过上限
 * 时滚动——滚动条用 OverlayScrollbar，原生滚动条隐藏（全项目禁止系统滚动条）。
 */
export function Textarea({
	value,
	onChange,
	className,
	style,
	rows = 2,
	maxRows = 12,
	...rest
}: Omit<TextareaHTMLAttributes<HTMLTextAreaElement>, 'value' | 'onChange'> & {
	value: string
	onChange?: (v: string) => void
	maxRows?: number
}) {
	const field = useRef<HTMLTextAreaElement>(null)
	return (
		<span className={styles.textareaShell}>
			<textarea
				{...rest}
				ref={field}
				rows={rows}
				className={[
					'nl-input',
					'nl-scroll-hidden',
					styles.input,
					styles.textarea,
					className,
				]
					.filter(Boolean)
					.join(' ')}
				style={
					{
						...style,
						'--textarea-rows': rows,
						'--textarea-max-rows': maxRows,
					} as CSSProperties
				}
				value={value}
				onChange={(event) => onChange?.(event.target.value)}
			/>
			<OverlayScrollbar targetRef={field} />
		</span>
	)
}

type SelectOption<T extends string> = {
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
				className={`nl-input ${styles.input} ${styles.select}`}
				value={value}
				disabled={disabled}
				onChange={(event) => onChange(event.target.value as T)}
			>
				{renderOptions(options)}
			</select>
			<SelectChevron size={15} />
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
			className={[styles.compactSelectShell, className]
				.filter(Boolean)
				.join(' ')}
			style={style}
		>
			<select
				{...rest}
				className={`nl-input ${styles.input} ${styles.compactSelect}`}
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

/** 开关（设置 / Provider 通用） */
export function Toggle({
	on,
	onChange,
	disabled,
	title,
	'aria-label': ariaLabel,
	'data-testid': testId,
}: {
	on: boolean
	onChange: (next: boolean) => void
	disabled?: boolean
	title?: string
	'aria-label'?: string
	'data-testid'?: string
}) {
	return (
		<button
			type="button"
			role="switch"
			aria-checked={on}
			aria-label={ariaLabel}
			disabled={disabled}
			data-testid={testId}
			onClick={() => onChange(!on)}
			title={title}
			className={`${styles.toggle} ${on ? styles.toggleOn : ''}`}
		>
			<span className={`${styles.knob} ${on ? styles.knobOn : ''}`} />
		</button>
	)
}
