import { Upload } from 'lucide-react'
import type { ReactNode } from 'react'
import { useRef, useState } from 'react'
import styles from './FileDrop.module.css'

/**
 * 文件拖放区：拖入、点击、Enter/Space 三种打开方式同源；
 * 原生 <input type="file" hidden> 只存在于本组件内部。
 */
export function FileDrop({
	onFiles,
	onPick,
	accept,
	multiple = true,
	disabled,
	title,
	description,
	actionLabel,
	icon,
	className,
	testId,
}: {
	onFiles: (files: File[]) => void
	/** Use the host file chooser when a durable filesystem path is required. */
	onPick?: () => void
	accept?: string
	multiple?: boolean
	disabled?: boolean
	title: ReactNode
	description?: ReactNode
	actionLabel?: ReactNode
	icon?: ReactNode
	className?: string
	testId?: string
}) {
	const inputRef = useRef<HTMLInputElement | null>(null)
	const [dragging, setDragging] = useState(false)
	const dragDepth = useRef(0)

	const openPicker = () => {
		if (disabled) return
		if (onPick) onPick()
		else inputRef.current?.click()
	}
	const emit = (list: FileList | null) => {
		if (disabled || !list) return
		const files = [...list]
		if (files.length > 0) onFiles(files)
	}

	return (
		<span className={styles.shell} data-testid={testId}>
			<input
				ref={inputRef}
				type="file"
				hidden
				tabIndex={-1}
				accept={accept}
				multiple={multiple}
				disabled={disabled}
				aria-hidden="true"
				onChange={(event) => {
					emit(event.target.files)
					event.target.value = ''
				}}
			/>
			<button
				type="button"
				disabled={disabled}
				data-dragging={dragging || undefined}
				className={[styles.drop, className].filter(Boolean).join(' ')}
				onClick={openPicker}
				onDragEnter={(event) => {
					event.preventDefault()
					dragDepth.current += 1
					if (!disabled) setDragging(true)
				}}
				onDragOver={(event) => event.preventDefault()}
				onDragLeave={(event) => {
					event.preventDefault()
					dragDepth.current = Math.max(0, dragDepth.current - 1)
					if (dragDepth.current === 0) setDragging(false)
				}}
				onDrop={(event) => {
					event.preventDefault()
					dragDepth.current = 0
					setDragging(false)
					emit(event.dataTransfer.files)
				}}
			>
				<span className={styles.icon} aria-hidden="true">
					{icon ?? <Upload size={18} strokeWidth={1.8} />}
				</span>
				<span className={styles.title}>{title}</span>
				{description ? (
					<span className={styles.description}>{description}</span>
				) : null}
				{actionLabel ? (
					<span className={styles.action}>{actionLabel}</span>
				) : null}
			</button>
		</span>
	)
}
