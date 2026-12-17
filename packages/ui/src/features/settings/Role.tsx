import {
	type CommandInput,
	type CommandOutput,
	type ConfigUpdate,
	type ProductionRole,
	type RoleModelBinding,
	roleModelDefaults,
} from '@novelive/creator/contract'
import { Pencil, RotateCcw } from 'lucide-react'
import { useEffect, useState } from 'react'
import { useTranslation } from 'react-i18next'
import {
	Button,
	type CrewRoleId,
	FollowGlobalField,
	KvRow,
	Modal,
	SegmentedTabs,
	Select,
	Spinner,
	Textarea,
	Toggle,
} from '../../kit'
import { call } from './api'
import { useSettingsDraft } from './drafts'
import {
	stepName,
	toolDescription,
	toolName,
	writerPresetOptions,
} from './labels'
import { Binding, bindingLabel } from './Models'
import {
	Count,
	Group,
	type PreferencesProps,
	Row,
	Switch,
	useHeaderSave,
} from './Preferences'
import s from './Preferences.module.css'

type View = CommandOutput<'crew.roleSettings.get'>
type Patch = CommandInput<'crew.roleSettings.save'>['patch']
type RoleProps = PreferencesProps & {
	workId?: string
	role: CrewRoleId
	local: boolean
	onManagePresets?: () => void
}
export function Role(props: RoleProps) {
	const { role, workId, local } = props
	const [view, set] = useState<View>()
	const [variant, setVariant] = useState<View>()
	const [revision, reload] = useState(0)
	const [steps, setSteps] = useState<View['responsibilities']>()
	const preset = props.config.creationDefaults?.workflowPreset ?? 'default'
	useEffect(() => {
		let active = true
		if (revision > 0) set(undefined)
		void call('crew.roleSettings.get', { role, workId }).then((v) => {
			if (active) set(v)
		})
		if (role === 'painter')
			void call('crew.roleSettings.get', {
				workId,
				role: 'painterVariant',
			}).then((v) => {
				if (active) setVariant(v)
			})
		if (!local)
			void call('workflow.presets.list', {}).then(({ presets }) => {
				if (active)
					setSteps(
						presets
							.find((p) => p.name === preset)
							?.steps.filter((s) => s.role === role)
							.map((s) => ({
								stepId: s.stepId,
								enabled: s.enabled,
								autoAccept: s.autoAccept ?? s.gate === 'auto',
								maxReviewRounds: s.maxReviewRounds ?? (s.maxRetries ?? 0) + 1,
							})),
					)
			})
		return () => {
			active = false
		}
	}, [workId, role, local, preset, revision])
	if (!view || (role === 'painter' && !variant)) return <Spinner />
	return (
		<RoleEditor
			{...props}
			key={revision}
			view={view}
			variant={variant}
			steps={steps}
			onSaved={() => {
				reload(revision + 1)
			}}
		/>
	)
}
function RoleEditor({
	config,
	role,
	local,
	workId,
	save,
	view,
	variant,
	steps,
	onSaved,
	onManagePresets,
}: RoleProps & {
	view: View
	variant?: View
	steps?: View['responsibilities']
	onSaved: () => void
}) {
	const { t } = useTranslation('settings')
	const [pending, set] = useSettingsDraft('role', workId, role)
	const {
		patch: draft = {},
		diff,
		fastDiff,
		revision = view.revision,
	} = pending ?? {}
	const [writerPresets, setWriterPresets] =
		useState<CommandOutput<'writer.presets.list'>>()
	const [selected, setWriterPreset] = useSettingsDraft(
		'writerSelection',
		workId,
	)
	const writerPreset = role === 'writer' ? selected : undefined
	useEffect(() => {
		if (role !== 'writer') return
		let active = true
		void call('writer.presets.list', local && workId ? { workId } : {}).then(
			(result) => {
				if (active) setWriterPresets(result)
			},
		)
		return () => {
			active = false
		}
	}, [role, local, workId])
	const change = (patch: Patch) =>
		set({ ...pending, revision, patch: { ...draft, ...patch } })
	const production = config.production
	const prefs = production.roleSettings?.[role]
	const localFields = local ? view.overrides : undefined
	const source = {
		work: t('本作自定'),
		global: t('全局'),
		default: t('默认'),
		step: t('流程步骤'),
		regular: t('沿用常规模型'),
	}
	function binding(key: ProductionRole, fast: boolean, label: string) {
		const base = fast
			? production.roleFastModels?.[key]
			: (production.roleModels[key] ?? roleModelDefaults[key])
		const data = key === 'painterVariant' ? variant : view
		const field = fast ? 'fastBinding' : 'binding'
		const bindingDraft =
			key === 'painterVariant' ? (fast ? fastDiff : diff) : draft[field]
		const own =
			bindingDraft === undefined ? (local ? data?.[field] : base) : bindingDraft
		const resolved = fast ? data?.effectiveFastBinding : data?.effectiveBinding
		const selected = local ? (own ?? base) : own
		const provider = config.providers.find((p) => p.id === resolved?.providerId)
		const current = resolved && (
			<>
				{t('当前生效：{{model}}', {
					model: resolved.actualModel
						? [provider?.name, resolved.actualModel].filter(Boolean).join(' · ')
						: t('未指定'),
				})}
				{local && ' · ' + source[resolved.source]}
				{resolved.fallbackReason && resolved.source !== 'regular' && (
					<span className={s.problem}>
						{' '}
						· {t('绑定不可用，请检查模型能力与配置。')}
					</span>
				)}
			</>
		)
		const update = (v: RoleModelBinding | null) => {
			if (key === 'painterVariant') {
				set({ ...pending, revision, [fast ? 'fastDiff' : 'diff']: v })
			} else change({ [field]: v })
		}
		const picker = (
			<Binding
				config={config}
				label={label}
				empty={local ? t('跟随全局') : fast ? t('沿用常规模型') : t('职务默认')}
				value={selected}
				change={(v) =>
					update(v ?? (local || fast ? null : roleModelDefaults[key]))
				}
			/>
		)
		return local ? (
			<div className={s.bindingSource}>
				<FollowGlobalField
					className={s.formRow}
					label={label}
					globalValue={bindingLabel(config, base)}
					isCustom={!!own}
					onModeChange={(custom) =>
						update(
							custom
								? (base ??
										data?.effectiveBinding.binding ??
										roleModelDefaults[key])
								: null,
						)
					}
				>
					{picker}
				</FollowGlobalField>
				<span className={s.muted}>{current}</span>
			</div>
		) : (
			<Row label={label} description={current}>
				<div className={s.bindingPicker}>{picker}</div>
			</Row>
		)
	}
	const duties = local ? view.responsibilities : (steps ?? [])
	const custom =
		draft.responsibilities === undefined
			? local
				? localFields?.responsibilities
				: prefs?.responsibilities
			: draft.responsibilities
	const tasks = duties.map((d) => ({
		...d,
		...custom?.find((c) => c.stepId === d.stepId),
	}))
	function duty(id: string, patch: Partial<View['responsibilities'][number]>) {
		change({
			responsibilities: [
				...(custom ?? []).filter((d) => d.stepId !== id),
				{ stepId: id, ...custom?.find((d) => d.stepId === id), ...patch },
			],
		})
	}
	const taskRows = tasks.map((item) => (
		<div key={item.stepId}>
			<Switch
				label={stepName(item.stepId)}
				on={!!item.enabled}
				onChange={(enabled) => duty(item.stepId, { enabled })}
			/>
			<Switch
				label={t('自动通过')}
				on={!!item.autoAccept}
				onChange={(autoAccept) => duty(item.stepId, { autoAccept })}
			/>
			{item.stepId === 'chapter_review' && (
				<Count
					label={t('审稿总轮数')}
					min={1}
					value={item.maxReviewRounds ?? 1}
					onChange={(maxReviewRounds) => duty(item.stepId, { maxReviewRounds })}
				/>
			)}
		</div>
	))
	const reset = () => {
		set(undefined)
		if (role === 'writer') setWriterPreset(undefined)
	}
	async function submit() {
		const hasRoleChanges =
			Object.keys(draft).length > 0 ||
			diff !== undefined ||
			fastDiff !== undefined
		if (hasRoleChanges) {
			if (local && workId) {
				if (Object.keys(draft).length)
					await call('crew.roleSettings.save', {
						workId,
						role,
						revision,
						patch: draft,
					})
				if (diff !== undefined || fastDiff !== undefined) {
					const latest = await call('crew.roleSettings.get', {
						workId,
						role: 'painterVariant',
					})
					await call('crew.roleSettings.save', {
						workId,
						role: 'painterVariant',
						revision: latest.revision,
						patch: { binding: diff, fastBinding: fastDiff },
					})
				}
			} else {
				const patch: ConfigUpdate['production'] = {
					roleModels: {
						...(draft.binding ? { [role]: draft.binding } : {}),
						...(diff ? { painterVariant: diff } : {}),
					},
					roleFastModels: {
						...(draft.fastBinding !== undefined
							? { [role]: draft.fastBinding }
							: {}),
						...(fastDiff !== undefined ? { painterVariant: fastDiff } : {}),
					},
					roleSettings: {
						[role]: {
							...(draft.systemPrompt != null
								? { systemPrompt: draft.systemPrompt }
								: {}),
							...(draft.responsibilities
								? { responsibilities: draft.responsibilities }
								: {}),
							toolPermissions: Object.fromEntries(
								Object.entries(draft.toolPermissions ?? {}).filter(
									([, v]) => v !== null,
								),
							),
						},
					},
				}
				await save({ production: patch })
			}
		}
		if (role === 'writer' && writerPreset !== undefined) {
			if (local && workId) {
				await call('writer.presets.select', {
					workId,
					id: writerPreset || null,
				})
			} else if (writerPreset) {
				await call('writer.presets.default', { id: writerPreset })
			}
			setWriterPresets(
				await call('writer.presets.list', local && workId ? { workId } : {}),
			)
		}
		reset()
		onSaved()
	}
	useHeaderSave({
		dirty:
			Object.keys(draft).length > 0 ||
			diff !== undefined ||
			fastDiff !== undefined ||
			writerPreset !== undefined,
		save: submit,
		reset,
	})
	const currentPreset =
		writerPreset ??
		(local
			? (writerPresets?.overrideId ?? '')
			: (writerPresets?.defaultId ?? ''))
	return (
		<>
			<Group title={t('模型')}>
				{binding(role, false, t('模型绑定'))}
				{binding(role, true, t('快速模型'))}
				{role === 'painter' && binding('painterVariant', false, t('差分模型'))}
				{role === 'painter' &&
					binding('painterVariant', true, t('差分快速模型'))}
				{role === 'writer' && writerPresets && (
					<KvRow className={s.formRow} label={t('编剧预设')} labelWidth="wide">
						<div className={s.end}>
							{writerPresets.presets.length === 0 ? (
								<>
									<span className={s.muted}>{t('暂无预设')}</span>
									{onManagePresets && (
										<Button onClick={onManagePresets}>{t('管理预设')}</Button>
									)}
								</>
							) : !local && writerPresets.presets.length <= 4 ? (
								<SegmentedTabs
									ariaLabel={t('编剧预设')}
									value={currentPreset}
									items={writerPresets.presets.map((p) => ({
										value: p.id,
										label: p.name,
									}))}
									onChange={setWriterPreset}
								/>
							) : (
								<Select
									aria-label={t('编剧预设')}
									value={currentPreset}
									options={writerPresetOptions(writerPresets, local)}
									onChange={setWriterPreset}
								/>
							)}
						</div>
					</KvRow>
				)}
			</Group>
			<Group>
				<RolePrompt
					view={view}
					globalPrompt={prefs?.systemPrompt}
					draft={draft.systemPrompt}
					onChange={(systemPrompt) => change({ systemPrompt })}
				/>
			</Group>
			<Group title={t('工具')}>
				{view.tools.map((tool) => {
					const name = tool.name
					const global = prefs?.toolPermissions?.[name] ?? true
					const current =
						draft.toolPermissions?.[name] === undefined
							? local
								? localFields?.toolPermissions?.[name]
								: global
							: draft.toolPermissions[name]
					const update = (value: boolean | null) =>
						change({
							toolPermissions: { ...draft.toolPermissions, [name]: value },
						})
					const locked = local && name === 'crew_delegate' && !global
					const toggle = (
						<Toggle
							key={name}
							aria-label={toolName(name)}
							disabled={locked}
							on={!locked && (current ?? global)}
							onChange={update}
						/>
					)
					return local ? (
						<FollowGlobalField
							className={s.formRow}
							key={name}
							ariaLabel={toolName(name)}
							label={
								<span className={s.fieldLabelStack}>
									<span>{toolName(name)}</span>
									<span className={s.muted}>{toolDescription(name)}</span>
								</span>
							}
							globalValue={global ? t('开启') : t('关闭')}
							isCustom={current != null}
							onModeChange={(own) => update(own ? global : null)}
						>
							{toggle}
						</FollowGlobalField>
					) : (
						<Row
							key={name}
							label={toolName(name)}
							description={toolDescription(name)}
						>
							{toggle}
						</Row>
					)
				})}
			</Group>
			{tasks.length > 0 && (
				<Group title={t('流程职责')}>
					{local ? (
						<FollowGlobalField
							className={s.formRow}
							label={t('职务职责')}
							globalValue={t('流程预设')}
							isCustom={custom != null}
							onModeChange={(own) =>
								change({ responsibilities: own ? tasks : null })
							}
						>
							{taskRows}
						</FollowGlobalField>
					) : (
						taskRows
					)}
				</Group>
			)}
		</>
	)
}

export function RolePrompt({
	view,
	globalPrompt,
	draft,
	onChange,
	compact = false,
}: {
	view: View
	globalPrompt?: string
	draft?: string | null
	onChange: (value: string | null) => void
	compact?: boolean
}) {
	const { t } = useTranslation('settings')
	const [editing, edit] = useState<string>()
	const { builtInPrompt } = view
	const inherited = globalPrompt || builtInPrompt
	const custom =
		(draft === undefined ? view.overrides.systemPrompt : draft) != null
	const current =
		draft === undefined
			? view.systemPrompt
			: draft === null
				? inherited
				: draft || builtInPrompt
	const label = t('系统提示词')
	const choose = (own: boolean) => {
		if (own !== custom) onChange(own ? inherited : null)
	}
	const actions = (
		<span className={s.end}>
			<span className={s.muted}>
				{current === builtInPrompt ? t('默认') : t('已修改')}
			</span>
			<Button
				icon={Pencil}
				size={compact ? 'sm' : 'md'}
				onClick={() => edit(current)}
			>
				{t('编辑系统提示词')}
			</Button>
		</span>
	)
	const close = () => edit(undefined)
	return (
		<>
			{view.workId && !compact ? (
				<FollowGlobalField
					className={s.formRow}
					label={label}
					globalValue={actions}
					isCustom={custom}
					onModeChange={choose}
				>
					{actions}
				</FollowGlobalField>
			) : (
				<Row label={label}>{actions}</Row>
			)}
			{compact && (
				<SegmentedTabs
					ariaLabel={label}
					size="sm"
					value={custom ? 'custom' : 'follow'}
					items={[
						{ value: 'follow', label: t('跟随全局') },
						{ value: 'custom', label: t('本作自定') },
					]}
					onChange={(v) => choose(v === 'custom')}
				/>
			)}
			<Modal
				open={editing !== undefined}
				title={t('编辑系统提示词')}
				size="wide"
				onClose={close}
				footer={
					<>
						<div className={s.grow}>
							<Button
								variant="ghost"
								icon={RotateCcw}
								onClick={() => edit(builtInPrompt)}
							>
								{t('恢复默认')}
							</Button>
						</div>
						<Button onClick={close}>{t('取消')}</Button>
						<Button
							variant="primary"
							disabled={!editing?.trim()}
							onClick={() => {
								if (editing !== undefined && editing !== current)
									onChange(
										!view.workId && editing === builtInPrompt ? '' : editing,
									)
								close()
							}}
						>
							{t('应用')}
						</Button>
					</>
				}
			>
				<Textarea
					aria-label={label}
					value={editing ?? ''}
					onChange={edit}
					rows={14}
					maxRows={20}
				/>
			</Modal>
		</>
	)
}
