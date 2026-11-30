import type { CommandInput } from '@novelive/creator/contract'
import {
	BookOpen,
	FileImage,
	FileType2,
	type LucideIcon,
	X,
} from 'lucide-react'
import { type ReactNode, useLayoutEffect, useRef } from 'react'
import { IconButton } from '../../components/Button'
import { Stepper } from '../../components/Extended'
import { formatPath, useHomeDir } from '../../format/path'
import { msg, scoped } from '../../i18n'
import styles from './ImportPage.module.css'

const t = scoped('import')

type Encoding = NonNullable<CommandInput<'import.file'>['encoding']>

export const encodingNames: Record<Encoding, string> = {
	'utf-8': 'UTF-8',
	gb18030: msg('GB18030（简体）'),
	big5: msg('Big5（繁体）'),
	shift_jis: msg('Shift_JIS（日文）'),
	'utf-16le': 'UTF-16 LE',
	'utf-16be': 'UTF-16 BE',
}

const steps = [msg('选择文件'), msg('核对信息'), msg('插图与参考')]

/** 向导步骤指示：共享 Stepper 负责视觉，这里补上 aria-current 步骤语义。 */
export function WizardStepper({ current }: { current: number }) {
	const host = useRef<HTMLDivElement>(null)
	useLayoutEffect(() => {
		const root = host.current?.firstElementChild
		if (!root) return
		for (const [index, item] of [...root.children].entries()) {
			if (index === current) item.setAttribute('aria-current', 'step')
			else item.removeAttribute('aria-current')
		}
	}, [current])
	return (
		<div ref={host} className={styles.stepperHost}>
			<Stepper steps={steps.map((step) => t(step))} current={current} />
		</div>
	)
}

export const fileName = (path: string) => path.split(/[\\/]/).pop() ?? path
export const extIcon: Record<string, LucideIcon> = {
	epub: BookOpen,
	docx: FileType2,
	pdf: FileImage,
}

/** 文件行：图标 + 文件名 + 类型标签，悬停/聚焦浮出移除按钮 */
export function FileRow({
	path,
	icon: Icon,
	tag,
	onRemove,
}: {
	path: string
	icon: LucideIcon
	tag: string
	onRemove?: () => void
}) {
	return (
		<div className={`hover-row ${styles.fileRow}`}>
			<Icon
				aria-hidden="true"
				size={18}
				strokeWidth={1.8}
				className={styles.fileIcon}
			/>
			<span className={styles.fileName}>{fileName(path)}</span>
			<span className={`label-caps label-caps-zh ${styles.fileTag}`}>
				{tag}
			</span>
			{onRemove ? (
				<span className="row-actions">
					<IconButton
						icon={X}
						label={t('移除 {{value}}', { value: fileName(path) })}
						size={26}
						iconSize={13}
						onClick={onRemove}
					/>
				</span>
			) : null}
		</div>
	)
}

/** 虚线拖选区：图标 + 主标题 + 一行辅助说明 */
export function DropZone({
	icon: Icon,
	title,
	caption,
	disabled,
	'aria-label': ariaLabel,
	onPick,
}: {
	icon: LucideIcon
	title: string
	caption: string
	disabled?: boolean
	'aria-label': string
	onPick: () => void
}) {
	return (
		<button
			type="button"
			className={styles.drop}
			aria-label={ariaLabel}
			disabled={disabled}
			onClick={onPick}
		>
			<Icon aria-hidden="true" size={24} strokeWidth={1.6} />
			<strong>{title}</strong>
			<span>{caption}</span>
		</button>
	)
}

/** 只读路径选取行：玻璃输入壳 + 行尾操作按钮 */
export function PickerField({
	label,
	value,
	placeholder,
	action,
}: {
	label: string
	value: string
	placeholder: string
	action: ReactNode
}) {
	const home = useHomeDir()
	const empty = value.trim() === ''
	const display = empty ? placeholder : formatPath(value, home)
	const shown = (
		<span
			className={styles.pickerValue}
			data-placeholder={empty || undefined}
			title={empty ? undefined : value}
		>
			{display}
		</span>
	)
	return (
		<div className={styles.field}>
			<span className={`label-caps label-caps-zh ${styles.fieldLabel}`}>
				{label}
			</span>
			<span className={styles.picker}>
				{shown}
				{action}
			</span>
		</div>
	)
}
