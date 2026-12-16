import type { CSSProperties, Ref, TextareaHTMLAttributes } from 'react'
import { useCallback, useRef } from 'react'
import { OverlayScrollbar } from '../layout/ScrollArea'
import styles from './Textarea.module.css'
import inputStyles from './TextInput.module.css'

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
	ref,
	...rest
}: Omit<TextareaHTMLAttributes<HTMLTextAreaElement>, 'value' | 'onChange'> & {
	value: string
	onChange?: (v: string) => void
	maxRows?: number
	/** 需要命令式访问（focus / setSelectionRange / OverlayScrollbar 目标）时传入。 */
	ref?: Ref<HTMLTextAreaElement>
}) {
	const field = useRef<HTMLTextAreaElement>(null)
	const setRefs = useCallback(
		(el: HTMLTextAreaElement | null) => {
			field.current = el
			if (typeof ref === 'function') ref(el)
			else if (ref) ref.current = el
		},
		[ref],
	)
	return (
		<span className={styles.textareaShell}>
			<textarea
				{...rest}
				ref={setRefs}
				rows={rows}
				className={[
					'nl-scroll-hidden',
					inputStyles.input,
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
