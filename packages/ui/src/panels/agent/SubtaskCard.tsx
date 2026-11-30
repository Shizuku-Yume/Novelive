import { CircleAlert, CircleCheck, CircleDashed, GitBranch } from 'lucide-react'
import { type ReactNode, useState } from 'react'
import { Spinner } from '../../components/Button'
import { Chip } from '../../components/Card'
import { Collapse } from '../../components/Collapse'
import { msg, scoped } from '../../i18n'
import { ChevronIcon } from './ChevronIcon'
import styles from './MessageView.module.css'
import { isPlainObject } from './part-utils'
import type { Activity } from './proposal-types'
import type { Part } from './session'

const t = scoped('agent')

/* ---- 子任务卡：可展开，嵌套显示子正文（只嵌一层） ---- */
const subtaskLabels = {
	running: msg('进行中'),
	done: msg('完成'),
	partial: msg('部分完成'),
	timed_out: msg('已超时'),
	policy_blocked: msg('已拦截'),
	failed: msg('失败'),
	cancelled: msg('已取消'),
}

/* 子任务角色 → 本地化名称，绝不渲染原始枚举 */
const roleNames: Record<string, string> = {
	organizer: msg('整理'),
	writer: msg('写手'),
	reviewer: msg('审稿'),
	artDirector: msg('美术指导'),
	visualAuditor: msg('视觉审核'),
	investigator: msg('调查员'),
	continuity_checker: msg('连贯性检查'),
	bible_auditor: msg('设定审计'),
}

function roleChip(role: string | undefined): string {
	return (role && roleNames[role] ? t(roleNames[role]) : '') || t('子任务')
}

/* 子任务标题：后端通常给任务文本；若为空或恰好是角色枚举，退回本地化角色名 */
function subtaskTitle(part: { label: string; role?: string }): string {
	const label = part.label.trim()
	if (!label || (part.role ? label === part.role : label in roleNames))
		return roleChip(part.role)
	return part.label
}

export type SubtaskPart = Extract<Part, { type: 'subtask' }>
const partTypes = ['text', 'reasoning', 'image', 'tool', 'subtask', 'proposal']
export function readNestedParts(part: SubtaskPart): Part[] {
	if (!('parts' in part) || !Array.isArray(part.parts)) return []
	// 后端契约暂未包含子任务嵌套部件，这里做前向兼容的轻量形状校验
	return part.parts.filter(
		(item): item is Part =>
			isPlainObject(item) &&
			typeof item.type === 'string' &&
			partTypes.includes(item.type),
	)
}

function subtaskStatusLabel(
	part: Extract<Part, { type: 'subtask' }>,
	activity: Activity,
): string {
	return part.status === 'running' && activity === 'stopped'
		? t('已停止')
		: part.status === 'running' && activity !== 'streaming'
			? t('已取消')
			: t(subtaskLabels[part.status])
}

export function SubtaskFlatRow({
	part,
	activity,
}: {
	part: Extract<Part, { type: 'subtask' }>
	activity: Activity
}) {
	const running = part.status === 'running' && activity === 'streaming'
	const failed =
		part.status === 'failed' ||
		part.status === 'timed_out' ||
		part.status === 'policy_blocked'
	const label = subtaskStatusLabel(part, activity)
	return (
		<div className={`glass-panel ${styles.glassCard}`}>
			<div className={styles.cardHead} data-static="true">
				<span
					className={styles.statusIcon}
					data-tone={
						failed
							? 'error'
							: part.status === 'done'
								? 'success'
								: part.status === 'cancelled'
									? 'muted'
									: undefined
					}
				>
					{running ? (
						<Spinner size={14} />
					) : part.status === 'done' ? (
						<CircleCheck aria-hidden="true" size={15} strokeWidth={1.8} />
					) : part.status === 'cancelled' ? (
						<CircleDashed aria-hidden="true" size={15} strokeWidth={1.8} />
					) : (
						<CircleAlert aria-hidden="true" size={15} strokeWidth={1.8} />
					)}
				</span>
				<span className={styles.cardTitle}>{subtaskTitle(part)}</span>
				<Chip>{roleChip(part.role)}</Chip>
				<span
					className={`label-caps label-caps-zh ${styles.statusLabel}${running ? ' ink-shimmer' : ''}`}
					data-tone={failed ? 'error' : undefined}
				>
					{label}
				</span>
			</div>
		</div>
	)
}

export function SubtaskCard({
	part,
	activity,
	detail,
}: {
	part: Extract<Part, { type: 'subtask' }>
	activity: Activity
	/** 已渲染的嵌套部件（由调用方用 MessageParts 渲染）；为空时显示状态行 */
	detail?: ReactNode
}) {
	const [open, setOpen] = useState(false)
	const running = part.status === 'running' && activity === 'streaming'
	const failed =
		part.status === 'failed' ||
		part.status === 'timed_out' ||
		part.status === 'policy_blocked'
	const label = subtaskStatusLabel(part, activity)
	return (
		<div className={`glass-panel ${styles.glassCard}`}>
			<button
				type="button"
				className={styles.cardHead}
				aria-expanded={open}
				onClick={() => setOpen((value) => !value)}
			>
				<GitBranch
					aria-hidden="true"
					size={15}
					strokeWidth={1.8}
					className={styles.branchIcon}
				/>
				{running ? (
					<span className={styles.statusIcon}>
						<Spinner size={14} />
					</span>
				) : null}
				<span className={styles.cardTitle}>{subtaskTitle(part)}</span>
				<Chip>{roleChip(part.role)}</Chip>
				<span
					className={`label-caps label-caps-zh ${styles.statusLabel}${running ? ' ink-shimmer' : ''}`}
					data-tone={failed ? 'error' : undefined}
				>
					{label}
				</span>
				<ChevronIcon open={open} size={14} />
			</button>
			<Collapse open={open}>
				<div className={styles.subtaskBody}>
					{detail ? (
						detail
					) : (
						<div className={styles.subtaskDetail}>
							{part.status === 'done' ? (
								<CircleCheck
									aria-hidden="true"
									size={13}
									strokeWidth={1.8}
									className={styles.checkIcon}
								/>
							) : part.status === 'failed' ? (
								<CircleAlert
									aria-hidden="true"
									size={13}
									strokeWidth={1.8}
									className={styles.checkIcon}
									data-pass="false"
								/>
							) : (
								<CircleDashed aria-hidden="true" size={13} strokeWidth={1.8} />
							)}
							<span>{label}</span>
						</div>
					)}
				</div>
			</Collapse>
		</div>
	)
}
