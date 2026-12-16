import type {
	CommandInput,
	CommandOutput,
	ConfigUpdate,
	MaskedConfig,
	ModelAssignments,
	ModelProvider,
	RoleModelBinding,
	RuleRoleDto,
	WorkflowStepDto,
	WorkSettingsV2Patch,
} from '@novelive/creator/contract'
import { useCallback, useSyncExternalStore } from 'react'

type Drafts = {
	general: ConfigUpdate
	advanced: ConfigUpdate
	playback: MaskedConfig['playerDefaults']
	creation: NonNullable<MaskedConfig['creationDefaults']>
	slots: ModelAssignments
	connection: Partial<ModelProvider>
	role: {
		patch?: CommandInput<'crew.roleSettings.save'>['patch']
		diff?: RoleModelBinding | null
		fastDiff?: RoleModelBinding | null
		revision: string
	}
	workflow: {
		preset?: string
		steps?: WorkflowStepDto[]
		planRevision?: string
	}
	work: { patch: WorkSettingsV2Patch; revision: string }
	title: { text: string; revision: number }
	mark: string
	rule: { role: RuleRoleDto; chapterId: string; text: string }
	writerSelection: string
	writer: CommandOutput<'writer.presets.save'>
}

// 只保留本窗口尚未提交的差异。离开表单不触发写入，也不把密钥等输入放入浏览器存储。
const drafts = new Map<string, unknown>()
const listeners = new Set<() => void>()
function subscribe(listener: () => void) {
	listeners.add(listener)
	return () => listeners.delete(listener)
}
function notify() {
	for (const listener of listeners) listener()
}
export function discardGlobalDrafts() {
	for (const key of drafts.keys())
		if (key.startsWith('global:')) drafts.delete(key)
	notify()
}
function draftKey(field: keyof Drafts, workId?: string, owner?: string) {
	return `${workId ?? 'global'}:${field}:${owner ?? ''}`
}

// 两页各自保存差量，却共用作品修订。仅接续本次成功写入的基线，不跨过外部改动。
export function finishWorkSave(
	workId: string,
	submitted: Drafts['work'],
	revision: string,
) {
	for (const section of ['work', 'appearance']) {
		const key = draftKey('work', workId, section)
		const draft = drafts.get(key) as Drafts['work'] | undefined
		if (draft === submitted) drafts.delete(key)
		else if (draft?.revision === submitted.revision)
			drafts.set(key, { ...draft, revision })
	}
	notify()
}
export function useSettingsDraft<K extends keyof Drafts>(
	field: K,
	workId?: string,
	owner?: string,
) {
	const key = draftKey(field, workId, owner)
	const draft = useSyncExternalStore(
		subscribe,
		() => drafts.get(key) as Drafts[K] | undefined,
	)
	const set = useCallback(
		(next: Drafts[K] | undefined) => {
			if (next === undefined) drafts.delete(key)
			else drafts.set(key, next)
			notify()
		},
		[key],
	)
	return [draft, set] as const
}
