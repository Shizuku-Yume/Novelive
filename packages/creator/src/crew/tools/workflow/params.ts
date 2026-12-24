import {
	arr,
	bool,
	int,
	map,
	obj,
	oneOf,
	opt,
	type Static,
	str,
} from '@earendil-works/pi-schema'
import {
	failurePolicySchema,
	roleModelBindingSchema,
	stepKindSchema,
} from '../../../contract/settings'
import {
	CREW_ROLES,
	PROPOSAL_TARGET_KINDS,
	WORKFLOW_GATES,
	WORKFLOW_SCOPE_KINDS,
} from '../../../domain/project'

export const readPlanSchema = obj({
	volumeId: opt(
		str({
			minLength: 1,
			description: '默认读取本卷，不填作品编号。仅使用本工具返回的卷编号。',
		}),
	),
	chapterId: opt(
		str({
			minLength: 1,
			description: '不传参数先看可查章节，查询时原样使用返回的章节编号。',
		}),
	),
})

export type ReadPlanArgs = Static<typeof readPlanSchema>

const workflowStepInputSchema = obj({
	kind: opt(stepKindSchema),
	dependsOn: opt(arr(str({ minLength: 1 }), { uniqueItems: true })),
	modelBinding: opt(roleModelBindingSchema),
	failurePolicy: opt(failurePolicySchema),
	autoAccept: opt(bool()),
	pauseAfter: opt(bool()),
	pauseNote: opt(str()),
	requirement: opt(str({ minLength: 1 })),
	confirmCharacters: opt(bool()),
	confirmIllustrations: opt(bool()),
	id: str({ minLength: 1 }),
	label: opt(str({ minLength: 1 })),
	role: oneOf(CREW_ROLES),
	enabled: bool(),
	gate: oneOf(WORKFLOW_GATES),
	maxRetries: opt(int({ minimum: 0 })),
	maxReviewRounds: opt(int({ minimum: 1 })),
})

export const updatePlanSchema = obj({
	scopeKind: opt(oneOf(WORKFLOW_SCOPE_KINDS)),
	scopeId: opt(str({ minLength: 1 })),
	preset: opt(str({ minLength: 1 })),
	planRevision: opt(str({ minLength: 1 })),
	steps: opt(arr(workflowStepInputSchema, { minItems: 1 })),
})

export type UpdatePlanArgs = Static<typeof updatePlanSchema>

const customMarkInputSchema = obj({
	css: str(),
	perChar: bool(),
})

export const updateWorkSettingsSchema = obj({
	requirements: opt(
		str({
			description:
				'给编剧的改编要求：取舍、文风、称呼。画面风格不写在这里，改设定集的画风。',
		}),
	),
	adaptation: opt(oneOf(['faithful', 'balanced', 'condensed'] as const)),
	density: opt(oneOf(['loose', 'standard', 'aggressive'] as const)),
	targetLanguage: opt(str({ minLength: 1 })),
	resolution: opt(oneOf(['2K', '4K'] as const)),
	accentColor: opt(
		str({
			minLength: 1,
			description: '播放器界面的主题色，如 #6B8F8A；不影响画面。',
		}),
	),
	customMarks: opt(map(customMarkInputSchema)),
})

export type UpdateWorkSettingsArgs = Static<typeof updateWorkSettingsSchema>

export const workflowControlSchema = obj({
	action: oneOf([
		'pause',
		'resume',
		'set_priority',
		'approve',
		'return',
		'stop_after',
		'cancel_stop_after',
	] as const),
	chapterId: opt(
		str({
			minLength: 1,
			description: 'stop_after、cancel_stop_after 必填：做完哪一章停下。',
		}),
	),
	priority: opt(int({ minimum: 0, maximum: 100 })),
	proposalId: opt(
		str({
			description:
				'approve、return 必填：crew_show_card 的 list 查到的 proposalId。',
		}),
	),
	pick: opt(
		int({ minimum: 1, description: 'approve 选图卡时，创作者说的第几张。' }),
	),
	reason: opt(
		str({ description: '说明；return 时必填，照写创作者的修改意见。' }),
	),
})

export type WorkflowControlArgs = Static<typeof workflowControlSchema>

export const workflowDispatchSchema = obj({
	actionKind: oneOf(
		[
			'redo_chapter',
			'restage_chapter',
			'resynthesize_volume',
			'repaint',
			'finalize_canvas',
		] as const,
		{
			description:
				'redo_chapter 编剧重写整章；restage_chapter 台词不动，由导演重排整章的背景、站位、表情、换装与 CG，并补画新素材；repaint 剧本和演出不动，按现在的画风和设定重画一章、整本或一个角色的图，画好自动换上；resynthesize_volume 重新整理整卷设定；finalize_canvas 收尾。',
		},
	),
	targetKind: opt(
		oneOf(PROPOSAL_TARGET_KINDS, {
			description: 'repaint 整本重画时填 work，其余不用填。',
		}),
	),
	targetId: str({
		minLength: 1,
		description:
			'章节编号；一次只对应一章，涉及几章就分别调用几次。整本或整卷填作品编号。',
	}),
	asked: opt(
		bool({
			description:
				'创作者刚才明确要求做这件事时填 true，直接开工；由你提议的不填，先发确认卡。',
		}),
	),
	characterId: opt(
		str({
			description:
				'只用于 repaint：重画这个角色在全书的立绘和表情；只要某一章的，targetId 填那一章。',
		}),
	),
	missingOnly: opt(
		bool({
			description:
				'只用于 repaint：创作者只要求补上缺的图、灰色占位图时填 true，画好的图一张不动。',
		}),
	),
	reason: str({
		minLength: 1,
		pattern: '\\S',
		description:
			'交给成员的任务，创作者和成员都会看到：把创作者的具体要求写全，不要只写「按要求调整」。',
	}),
	scopeLabel: opt(str()),
})

export type WorkflowDispatchArgs = Static<typeof workflowDispatchSchema>
