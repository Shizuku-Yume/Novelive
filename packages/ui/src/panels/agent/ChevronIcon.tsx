import { ChevronDown } from 'lucide-react'
import styles from './MessageView.module.css'

export function ChevronIcon({
	open,
	size = 14,
}: {
	open: boolean
	size?: number
}) {
	return (
		<span className={`nl-chevron ${styles.chevron}`} data-open={open}>
			<ChevronDown aria-hidden="true" size={size} strokeWidth={1.8} />
		</span>
	)
}
