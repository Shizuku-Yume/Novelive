import { type ComponentProps, useRef } from 'react'
import { OverlayScrollbar } from '../../components/ScrollArea'
import styles from './MessageView.module.css'

export function ScrollField(props: ComponentProps<'textarea'>) {
	const field = useRef<HTMLTextAreaElement>(null)
	return (
		<div className={styles.fieldWrap}>
			<textarea ref={field} className={styles.field} {...props} />
			<OverlayScrollbar targetRef={field} />
		</div>
	)
}
