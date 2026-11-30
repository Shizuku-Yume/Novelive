import { Brain } from 'lucide-react'
import { useEffect, useState } from 'react'
import { Collapse } from '../../components/Collapse'
import { scoped } from '../../i18n'
import { ChevronIcon } from './ChevronIcon'
import styles from './MessageView.module.css'

const t = scoped('agent')

/* ---- 思考块：实时计时 + 扫光，点开看推理正文 ---- */
export function ThinkingBlock({
	text,
	active,
	defaultOpen,
}: {
	text: string
	active: boolean
	defaultOpen: boolean
}) {
	const [open, setOpen] = useState(defaultOpen)
	const [elapsed, setElapsed] = useState(0)
	// biome-ignore lint/correctness/useExhaustiveDependencies: elapsed 只在激活起点续算，不进依赖
	useEffect(() => {
		if (!active) return
		const startedAt = Date.now() - elapsed * 1000
		const timer = window.setInterval(() => {
			setElapsed((Date.now() - startedAt) / 1000)
		}, 100)
		return () => window.clearInterval(timer)
	}, [active])
	const label = active
		? t('正在思考 · {{seconds}}s', { seconds: elapsed.toFixed(1) })
		: elapsed > 0
			? t('思考了 {{seconds}} 秒', {
					seconds: Math.max(1, Math.round(elapsed)),
				})
			: t('思考过程')
	return (
		<div>
			<button
				type="button"
				className={styles.thinkingHead}
				aria-expanded={open}
				onClick={() => setOpen((value) => !value)}
			>
				<Brain
					aria-hidden="true"
					size={13}
					strokeWidth={1.8}
					className={styles.thinkingIcon}
					data-active={active}
				/>
				<span className={active ? 'ink-shimmer' : undefined}>{label}</span>
				<ChevronIcon open={open} size={13} />
			</button>
			<Collapse open={open}>
				<div className={styles.thinkingBody}>{text}</div>
			</Collapse>
		</div>
	)
}
