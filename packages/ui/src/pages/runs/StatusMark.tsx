import { AlertTriangle, CircleCheck, CircleX, Clock } from 'lucide-react'
import { Spinner } from '../../components'
import styles from './Runs.module.css'
import { flowStatusLabel, runStatusLabel } from './traceText'

/**
 * 状态视觉的两套词汇：
 * - 流状态（执行/步骤/条目）：running / done / attention / stopped (+waiting)
 * - run 状态（尝试行）：running / ok / partial / escalated / interrupted
 * 两者归一到同一组色调与图标；文字标签按词汇各自的表。
 */
type Tone = 'running' | 'done' | 'attention' | 'stopped' | 'waiting'

function toneOf(status: string): Tone {
	switch (status) {
		case 'running':
			return 'running'
		case 'done':
		case 'ok':
			return 'done'
		case 'attention':
		case 'partial':
		case 'escalated':
			return 'attention'
		case 'waiting':
			return 'waiting'
		default:
			return 'stopped'
	}
}

function StatusGlyph({ tone, size }: { tone: Tone; size: number }) {
	if (tone === 'running') return <Spinner size={size} />
	if (tone === 'done')
		return <CircleCheck aria-hidden="true" size={size} strokeWidth={1.8} />
	if (tone === 'attention')
		return <AlertTriangle aria-hidden="true" size={size} strokeWidth={1.8} />
	if (tone === 'waiting')
		return <Clock aria-hidden="true" size={size} strokeWidth={1.8} />
	return <CircleX aria-hidden="true" size={size} strokeWidth={1.8} />
}

/** 执行/步骤/条目状态 Chip：与章节行的状态标签同一形态（紧凑圆角矩形）。 */
export function FlowChip({ status }: { status: string }) {
	const tone = toneOf(status)
	return (
		<span className={styles.flowChip} data-tone={tone}>
			<StatusGlyph tone={tone} size={12} />
			<span>{flowStatusLabel(status)}</span>
		</span>
	)
}

/** 单次尝试（run）状态 Chip：文字用 run 状态词汇（完成/升级/中断…）。 */
export function RunChip({ status }: { status: string }) {
	const tone = toneOf(status)
	return (
		<span className={styles.flowChip} data-tone={tone}>
			<StatusGlyph tone={tone} size={12} />
			<span>{runStatusLabel(status)}</span>
		</span>
	)
}

/** 步骤行左侧的状态字形：运行中用 Spinner，等待用 muted 时钟，其余静态图标。 */
export function StepGlyph({
	status,
	size = 16,
}: {
	status: string
	size?: number
}) {
	const tone = toneOf(status)
	return (
		<span className={styles.stepGlyph} data-tone={tone}>
			<StatusGlyph tone={tone} size={size} />
		</span>
	)
}

/** 状态小图标（无文字）：缩略图角标用。 */
export function StatusIcon({
	status,
	size = 12,
}: {
	status: string
	size?: number
}) {
	return <StatusGlyph tone={toneOf(status)} size={size} />
}
