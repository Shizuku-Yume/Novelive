import type { WorkSettings } from '@novelive/format/model'
import type {
	WorkflowScopeKind,
	WorkflowStep,
	WorkStatus,
} from '../../../domain/project'
import type { WorkflowToolError } from './types'

export const ACCENT_HEX_RE =
	/^#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{6}|[0-9a-fA-F]{8})$/

export const WORK_STATUS_LABELS: Record<WorkStatus, string> = {
	idle: '空闲待命',
	running: '正在制作',
	waiting_confirm: '等待确认',
	queued: '排队等待',
	paused: '已暂停',
	needs_attention: '需要处理',
	done: '已完成',
}

export const SCOPE_KIND_LABELS: Record<WorkflowScopeKind, string> = {
	work: '作品级',
	volume: '卷级',
	chapter: '章节级',
}

export const ADAPTATION_LABELS: Record<WorkSettings['adaptation'], string> = {
	faithful: '忠实还原',
	balanced: '平衡改编',
	condensed: '精简节奏',
}

export const DENSITY_LABELS: Record<WorkSettings['stagingDensity'], string> = {
	loose: '舒缓',
	standard: '标准',
	aggressive: '紧凑',
}

export const DISPATCH_ACTION_LABELS = {
	redo_chapter: '重做整章内容',
	restage_chapter: '重排本章演出',
	resynthesize_volume: '重新梳理整卷资料',
	repaint: '重画画面',
	finalize_canvas: '收尾封版画布',
} as const

export function stepLabel(step: WorkflowStep): string {
	const raw = step.options?.label
	return typeof raw === 'string' && raw.length > 0 ? raw : '制作步骤'
}

export function workflowError<T>(
	message: string,
	details: T,
): WorkflowToolError<T> {
	return {
		content: [{ type: 'text' as const, text: message }],
		details,
		isError: true,
	}
}
