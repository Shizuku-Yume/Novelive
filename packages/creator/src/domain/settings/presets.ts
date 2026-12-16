import type { CrewRole, WorkflowGate } from '../project'
export interface WorkflowPresetStepDefinition {
	id: string
	label: string
	role: CrewRole
	enabled: boolean
	gate: WorkflowGate
	maxRetries?: number
	maxReviewRounds?: number
}

export type WorkflowPresetName = 'default' | 'full_auto'

export const WORKFLOW_PRESETS: Record<
	WorkflowPresetName,
	readonly WorkflowPresetStepDefinition[]
> = {
	default: [
		{
			id: 'outline',
			label: '卷大纲与资料整理',
			role: 'archivist',
			enabled: true,
			gate: 'manual',
			maxRetries: 2,
		},
		{
			id: 'first_chapter_visual',
			label: '首章视觉与画风定调',
			role: 'painter',
			enabled: true,
			gate: 'manual',
			maxRetries: 3,
		},
		{
			id: 'ch1_playtest',
			label: '第一章试玩验收',
			role: 'art_supervisor',
			enabled: true,
			gate: 'manual',
			maxRetries: 2,
		},
		{
			id: 'chapter_write',
			label: '第 2 章起自动编剧',
			role: 'writer',
			enabled: true,
			gate: 'auto',
			maxRetries: 3,
			maxReviewRounds: 3,
		},
		{
			id: 'chapter_review',
			label: '忠实度自动审校',
			role: 'reviewer',
			enabled: true,
			gate: 'auto',
			maxRetries: 2,
			maxReviewRounds: 3,
		},
		{
			id: 'chapter_direct',
			label: '舞台分镜调度',
			role: 'director',
			enabled: true,
			gate: 'auto',
			maxRetries: 2,
		},
		{
			id: 'chapter_paint',
			label: '后续章节自动出图',
			role: 'painter',
			enabled: true,
			gate: 'auto',
			maxRetries: 3,
		},
		{
			id: 'chapter_inspect',
			label: '美术视觉验收',
			role: 'art_supervisor',
			enabled: true,
			gate: 'auto',
			maxRetries: 2,
		},
	],
	full_auto: [
		{
			id: 'outline',
			label: '卷大纲与资料整理',
			role: 'archivist',
			enabled: true,
			gate: 'auto',
			maxRetries: 2,
		},
		{
			id: 'first_chapter_visual',
			label: '首章视觉与画风定调',
			role: 'painter',
			enabled: true,
			gate: 'auto',
			maxRetries: 3,
		},
		{
			id: 'ch1_playtest',
			label: '第一章试玩验收',
			role: 'art_supervisor',
			enabled: true,
			gate: 'auto',
			maxRetries: 2,
		},
		{
			id: 'chapter_write',
			label: '章节自动编剧',
			role: 'writer',
			enabled: true,
			gate: 'auto',
			maxRetries: 3,
			maxReviewRounds: 3,
		},
		{
			id: 'chapter_review',
			label: '忠实度自动审校',
			role: 'reviewer',
			enabled: true,
			gate: 'auto',
			maxRetries: 2,
			maxReviewRounds: 3,
		},
		{
			id: 'chapter_direct',
			label: '舞台分镜调度',
			role: 'director',
			enabled: true,
			gate: 'auto',
			maxRetries: 2,
		},
		{
			id: 'chapter_paint',
			label: '章节自动出图',
			role: 'painter',
			enabled: true,
			gate: 'auto',
			maxRetries: 3,
		},
		{
			id: 'chapter_inspect',
			label: '美术视觉验收',
			role: 'art_supervisor',
			enabled: true,
			gate: 'auto',
			maxRetries: 2,
		},
	],
}
