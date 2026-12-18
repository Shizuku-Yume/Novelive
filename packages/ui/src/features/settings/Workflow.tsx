import type {
	CommandOutput,
	ResolvedWorkflowStepDto,
	WorkflowPlanDto,
	WorkflowStepDto,
} from '@novelive/creator/contract'
import {
	ArrowRight,
	ChevronDown,
	ChevronUp,
	Copy,
	Plus,
	Save,
	Trash2,
} from 'lucide-react'
import { type ReactNode, useEffect, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { humanizeError } from '../../format/errors'
import {
	Banner,
	Button,
	CREW_ROLE_IDS,
	CREW_ROLE_META,
	Field,
	Modal,
	NumberInput,
	RoleAvatar,
	SegmentedTabs,
	Select,
	SortableDragHandle,
	type SortableItemContext,
	SortableList,
	Spinner,
	Textarea,
	TextInput,
	Toggle,
	useToast,
} from '../../kit'
import { call } from './api'
import { useSettingsDraft } from './drafts'
import { presetName, stepName } from './labels'
import { Binding, bindingLabel } from './Models'
import {
	Group,
	type PreferencesProps,
	useHeaderSave,
	useOperation,
} from './Preferences'
import form from './Preferences.module.css'
import s from './Workflow.module.css'

type Catalog = CommandOutput<'workflow.presets.list'>
type Props = PreferencesProps & { workId?: string; onEditDefaults: () => void }
export function Presets({
	value,
	catalog,
	onChange,
}: {
	value: string
	catalog: Catalog
	onChange: (value: string) => void
}) {
	const { t } = useTranslation('settings')
	const options = catalog.presets.map((p) => ({
		label: presetName(p.name),
		value: p.name,
	}))
	if (value === 'custom') options.push({ label: t('自定义'), value })
	return options.length <= 5 && options.every((p) => p.label.length <= 8) ? (
		<SegmentedTabs
			ariaLabel={t('流程预设')}
			items={options}
			value={value}
			onChange={onChange}
		/>
	) : (
		<Select
			aria-label={t('流程预设')}
			value={value}
			onChange={onChange}
			options={options}
		/>
	)
}

const PREPARATION = ['outline', 'first_chapter_visual', 'ch1_playtest']
const STEP_DEPS: Record<string, readonly string[]> = {
	first_chapter_visual: ['outline'],
	chapter_review: ['chapter_write'],
	chapter_direct: ['chapter_write'],
	chapter_paint: ['chapter_direct'],
	chapter_inspect: ['chapter_paint'],
}
function inChapter(step: WorkflowStepDto) {
	return !PREPARATION.includes(step.stepId)
}
export function editable(
	s: ResolvedWorkflowStepDto,
	index: number,
	steps: ResolvedWorkflowStepDto[],
): WorkflowStepDto {
	const {
		stepId,
		role,
		kind,
		enabled,
		gate,
		pauseAfter,
		pauseNote,
		modelBinding,
		failurePolicy,
		requirement,
		maxRetries,
		maxReviewRounds,
		confirmIllustrations,
		confirmCharacters,
		batchingMode,
	} = s
	// describeStep 为自定义检查动态补上前一项。不把位置固化为依赖。
	const previous =
		kind === 'custom_check'
			? steps
					.slice(0, index)
					.findLast((item) => item.enabled && inChapter(item))?.stepId
			: undefined
	const deps = s.dependsOn.filter(
		(id) => id !== previous && !STEP_DEPS[stepId]?.includes(id),
	)
	return {
		dependsOn: deps,
		stepId,
		role,
		kind,
		enabled,
		gate,
		pauseAfter,
		pauseNote,
		modelBinding,
		failurePolicy,
		requirement,
		maxRetries,
		maxReviewRounds,
		confirmIllustrations,
		confirmCharacters,
		batchingMode,
	}
}

export function workflowEdits(
	plan: WorkflowPlanDto,
	saved: WorkflowStepDto[],
	steps: WorkflowStepDto[],
	scopeKind: 'work' | 'chapter',
) {
	const structure =
		saved.length !== steps.length ||
		steps.some((s, i) => s.stepId !== saved[i].stepId)
	return steps.filter(
		(step, i) =>
			(structure && inChapter(step)) ||
			plan.steps[i]?.sourceScope === scopeKind ||
			JSON.stringify(saved[i]) !== JSON.stringify(step),
	)
}

function validOrder(steps: WorkflowStepDto[]) {
	const seen = new Set<string>()
	for (const step of steps) {
		if (
			seen.has('chapter_publish') ||
			STEP_DEPS[step.stepId]?.some((id) => !seen.has(id)) ||
			step.dependsOn?.some((id) => !seen.has(id))
		)
			return false
		seen.add(step.stepId)
	}
	return true
}

function focusRequirement(input: HTMLTextAreaElement | null) {
	input?.focus()
}

function retriesFor(step: WorkflowStepDto) {
	return (
		step.maxRetries ??
		(step.stepId === 'chapter_review' ? (step.maxReviewRounds ?? 3) - 1 : 3)
	)
}

type Chapter =
	CommandOutput<'crew.series'>['volumes'][number]['works'][number]['chapters'][number]

export function Workflow(props: Props) {
	const { workId } = props
	const { t } = useTranslation('settings')
	const [catalog, set] = useState<Catalog>()
	const [plan, setPlan] = useState<WorkflowPlanDto>()
	const [chapterId, choose] = useState('')
	const [chapters, setChapters] = useState<Chapter[]>([])
	const [revision, reload] = useState(0)
	const [error, setError] = useState('')
	useEffect(() => {
		let active = true
		if (revision > 0) set(undefined)
		async function load() {
			const [catalog, series] = await Promise.all([
				call('workflow.presets.list', { workId }),
				workId && call('crew.series', { workId }),
			])
			if (!active) return
			set(catalog)
			if (series) {
				const work = series.volumes
					.flatMap((v) => v.works)
					.find((w) => w.workId === workId)
				setChapters(
					work?.chapters.filter((c) => c.participatesInAdaptation) ?? [],
				)
			}
		}
		void load().catch((reason) => {
			if (active) setError(humanizeError(reason).message)
		})
		return () => {
			active = false
		}
	}, [workId, revision])
	useEffect(() => {
		if (!workId) return
		if (revision > 0) setPlan(undefined)
		let active = true
		void call('workflow.get', {
			workId,
			chapterId: chapterId || undefined,
		}).then(
			(result) => {
				if (active) setPlan(result)
			},
			(reason) => {
				if (active) setError(humanizeError(reason).message)
			},
		)
		return () => {
			active = false
		}
	}, [workId, chapterId, revision])
	if (error) return <Banner kind="error">{error}</Banner>
	if (!catalog || (workId && !plan)) return <Spinner />
	return (
		<Plan
			key={chapterId}
			{...props}
			plan={plan}
			catalog={catalog}
			isFirst={chapterId === chapters[0]?.chapterId}
			scope={
				workId && (
					<Select
						aria-label={t('应用范围')}
						options={[
							{ value: '', label: t('全作') },
							...chapters.map((c) => ({ label: c.title, value: c.chapterId })),
						]}
						value={chapterId}
						onChange={(id) => {
							if (id === chapterId) return
							setPlan(undefined)
							choose(id)
						}}
					/>
				)
			}
			refresh={() => reload(revision + 1)}
		/>
	)
}

function Plan({
	onEditDefaults,
	config,
	save,
	workId,
	catalog,
	plan,
	isFirst,
	scope,
	refresh,
}: Props & {
	catalog: Catalog
	plan?: WorkflowPlanDto
	isFirst: boolean
	scope: ReactNode
	refresh: () => void
}) {
	const { t } = useTranslation('settings')
	const toast = useToast()
	const [pending, setPending] = useSettingsDraft(
		'workflow',
		workId,
		plan?.chapterId,
	)
	const [expanded, show] = useState('')
	const [newName, rename] = useState('')
	const [modal, open] = useState(false)
	const { run, busy } = useOperation()
	const chapter = Boolean(plan?.chapterId)
	const target = chapter ? 'chapter' : 'work'
	const saved = plan?.steps.map(editable)
	const globalPreset = config.creationDefaults?.workflowPreset ?? 'default'
	const name =
		pending?.preset ?? (plan ? (plan.presetName ?? 'custom') : globalPreset)
	const preset = catalog.presets.find((p) => p.name === name)
	const planRevision = pending?.planRevision ?? plan?.planRevision
	const steps =
		pending?.steps ??
		(pending?.preset ? preset?.steps : saved) ??
		preset?.steps ??
		[]
	const preparation = steps.filter((step) => !inChapter(step))
	const prep = chapter
		? preparation.filter((step) => isFirst && step.stepId === 'ch1_playtest')
		: preparation
	const pipeline = steps.filter(
		(s) => inChapter(s) && s.stepId !== 'chapter_publish',
	)
	const publish = steps.find((s) => s.stepId === 'chapter_publish')
	const pace = plan?.batchingMode ?? config.creationDefaults?.batchingMode
	const invalid = steps.some(
		(s) => s.kind === 'custom_check' && !s.requirement?.trim(),
	)
	const canName =
		!invalid && !steps.some((s) => s.failurePolicy === 'keep_valid')
	function reset() {
		setPending(undefined)
		show('')
	}
	function choose(preset: string) {
		if (preset === 'custom') {
			reset()
			return
		}
		setPending({ preset, planRevision })
		show('')
	}
	function edit(next: WorkflowStepDto[]) {
		setPending({ ...pending, planRevision, steps: next })
	}
	function insert(at: number, copy?: WorkflowStepDto) {
		const stepId = crypto.randomUUID()
		const item: WorkflowStepDto = copy
			? {
					...copy,
					stepId,
					// 通过记录按步骤身份关联，副本不能沿用原项的结论。
					...(copy.failurePolicy === 'keep_valid'
						? { failurePolicy: 'stop_and_wait' }
						: {}),
				}
			: {
					stepId,
					kind: 'custom_check',
					role: 'reviewer',
					enabled: true,
					gate: 'manual',
					requirement: '',
				}
		const next = steps.slice()
		next.splice(at, 0, item)
		edit(next)
		show(stepId)
	}
	function reorder(next: WorkflowStepDto[]) {
		const ordered = [...preparation, ...next]
		if (publish) ordered.push(publish)
		if (!validOrder(ordered)) {
			toast(t('该顺序与步骤依赖冲突，已保持原顺序。'))
			return
		}
		edit(ordered)
	}
	async function saveAs() {
		const label = newName.trim()
		if (workId) {
			await call('workflow.presets.save', {
				workId,
				name: label,
				steps,
				planRevision: chapter ? undefined : planRevision,
			})
			toast(t('已另存预设'))
		} else {
			await save({
				workflowPresets: [
					...(config.workflowPresets ?? []),
					{ name: label, steps },
				],
				creationDefaults: { workflowPreset: label },
			})
			setPending(undefined)
		}
		refresh()
	}
	async function submit() {
		if (!workId) {
			if (pending?.steps) {
				open(true)
				return
			}
			await save({ creationDefaults: { workflowPreset: name } })
		} else if (plan && saved) {
			const destination = {
				workId,
				scopeKind: target,
				scopeId: plan.chapterId ?? workId,
				planRevision,
			} as const
			if (pending?.steps) {
				// 作用域内替换。只有完整的逐章序列才能表达改序和移除继承的检查；
				// 普通编辑保留本层已存项，不把上层未改的步骤钉死在本章。
				const changes = pending.preset
					? steps.filter((s) => inChapter(s) || prep.includes(s))
					: workflowEdits(plan, saved, steps, target)

				if (changes.length)
					await call('workflow.update', {
						...destination,
						steps: pending?.preset
							? changes.map((s) => ({ ...s, batchingMode: plan.batchingMode }))
							: changes,
					})
			} else {
				await call('workflow.applyPreset', {
					...destination,
					preset: name,
					batchingMode: plan.batchingMode,
				})
			}
		}
		setPending(undefined)
		refresh()
	}
	useHeaderSave({
		dirty: Boolean(pending),
		disabled: invalid || (!workId && !canName),
		save: submit,
		reset,
	})
	const policies = {
		stop_and_wait: t('停止并等待'),
		keep_valid: t('保留有效结果'),
		use_placeholder: t('使用占位图'),
	}
	const scopeNames = {
		preset: t('流程预设'),
		work: t('本作自定'),
		volume: t('本卷自定'),
		chapter: t('本章自定'),
	}
	function renderStep(step: WorkflowStepDto, ctx?: SortableItemContext) {
		const { stepId, role } = step
		const index = steps.indexOf(step)
		const custom = step.kind === 'custom_check'
		const review = stepId === 'chapter_review'
		const publication = stepId === 'chapter_publish'
		const playtest = stepId === 'ch1_playtest'
		const outline = stepId === 'outline'
		const visual = stepId === 'first_chapter_visual'
		const paint = stepId === 'chapter_paint'
		const current = !pending?.preset
			? plan?.steps.find((s) => s.stepId === stepId)
			: undefined
		const isOpen = expanded === stepId
		const canReuse =
			current?.allowedFailurePolicies.includes('keep_valid') &&
			current.role === role &&
			current.requirement === step.requirement &&
			JSON.stringify(current.modelBinding) === JSON.stringify(step.modelBinding)
		const allowed: ResolvedWorkflowStepDto['allowedFailurePolicies'] = paint
			? ['stop_and_wait', 'use_placeholder']
			: canReuse
				? ['stop_and_wait', 'keep_valid']
				: ['stop_and_wait']
		const manual =
			step.autoAccept === undefined ? step.gate === 'manual' : !step.autoAccept
		const secondary = outline
			? (step.confirmIllustrations ?? manual)
			: (step.confirmCharacters ?? manual)
		const retries = retriesFor(step)
		const change = (patch: Partial<WorkflowStepDto>) => {
			const next = { ...step, ...patch }
			if (
				next.failurePolicy === 'keep_valid' &&
				(next.role !== role ||
					next.requirement !== step.requirement ||
					'modelBinding' in patch)
			)
				next.failurePolicy = 'stop_and_wait'
			edit(steps.map((s) => (s === step ? next : s)))
		}
		const roleLabel = CREW_ROLE_META[role].label
		const title = custom
			? step.requirement?.trim() || t('自定义检查')
			: stepName(stepId)
		const failure =
			step.failurePolicy ?? (paint ? 'use_placeholder' : 'stop_and_wait')
		const approval =
			outline || visual
				? [
						manual && (outline ? t('目录') : t('画风')),
						secondary && (outline ? t('插图') : t('主要角色')),
					]
						.filter(Boolean)
						.join(t('、'))
				: ''
		function completion() {
			if (publication)
				return step.enabled && step.pauseAfter ? t('完成后停顿') : t('自动发布')
			if (!step.enabled) return t('已停用')
			if (approval) return t('确认{{items}}', { items: approval })
			if (manual) return t('手动确认')
			return step.pauseAfter && ctx ? t('完成后停顿') : t('自动通过')
		}
		const summary = [
			completion(),
			review && t('计划 · 共 {{count}} 轮', { count: retries + 1 }),
			step.enabled &&
				(paint || custom || visual) &&
				t('返修 {{count}} 次', { count: retries }),
			(paint || failure === 'keep_valid') && policies[failure],
			!playtest &&
				!publication &&
				step.modelBinding &&
				bindingLabel(config, step.modelBinding),
			current &&
				(chapter || current.sourceScope === 'volume') &&
				scopeNames[current.sourceScope],
		]
			.filter(Boolean)
			.join(' · ')
		const removed = steps.filter((s) => s !== step)
		const without = pipeline.filter((s) => s !== step)
		function atPosition(position: number) {
			return without.toSpliced(position, 0, step)
		}
		return (
			<div
				key={stepId}
				className={s.entry}
				data-open={isOpen}
				data-testid={`flow-step-${index}`}
			>
				<div className={form.settingRow}>
					{ctx && (
						<SortableDragHandle
							{...ctx.handleProps}
							label={`${t('排序')} ${title}`}
						/>
					)}
					<Button
						variant="unstyled"
						data-testid={`flow-step-toggle-${index}`}
						className={s.summary}
						aria-expanded={isOpen}
						onClick={() => show(isOpen ? '' : stepId)}
					>
						<RoleAvatar role={role} decorative size="sm" />
						<span className={s.identity}>
							<span className={s.name} title={title}>
								{title}
							</span>
							{title !== roleLabel && (
								<span className={s.job}>{roleLabel}</span>
							)}
						</span>
						<span className={s.brief} title={summary}>
							{summary}
						</span>
						{isOpen ? <ChevronUp size={16} /> : <ChevronDown size={16} />}
					</Button>
					{!publication && (
						<Toggle
							aria-label={t('启用步骤')}
							title={title}
							on={step.enabled}
							onChange={(enabled) => change({ enabled })}
						/>
					)}
				</div>
				{isOpen && (
					<div className={s.detail}>
						{custom && (
							<Field
								label={t('检查要求')}
								hint={
									!step.requirement?.trim()
										? t('请填写具体检查要求')
										: undefined
								}
							>
								<Textarea
									aria-label={t('检查要求')}
									ref={focusRequirement}
									value={step.requirement ?? ''}
									onChange={(requirement) => change({ requirement })}
								/>
							</Field>
						)}
						{(custom || playtest) && (
							<div className={s.field}>
								<span>{t('负责职务')}</span>
								<Select
									aria-label={t('负责职务')}
									value={role}
									options={CREW_ROLE_IDS.map((value) => ({
										value,
										label: CREW_ROLE_META[value].label,
									}))}
									onChange={(role) => change({ role })}
								/>
							</div>
						)}
						{!publication && !playtest && (
							<div className={s.field}>
								<span>{t('步骤模型')}</span>
								<Binding
									label={t('步骤模型')}
									config={config}
									value={step.modelBinding}
									empty={t('由职务决定')}
									change={(modelBinding) => change({ modelBinding })}
								/>
							</div>
						)}
						{!publication && (
							<div className={s.field}>
								<span>
									{outline ? t('目录') : visual ? t('画风') : t('完成方式')}
								</span>
								<SegmentedTabs
									ariaLabel={t('完成方式')}
									items={[
										{ value: 'manual', label: t('手动确认') },
										{ value: 'auto', label: t('自动通过') },
									]}
									value={manual ? 'manual' : 'auto'}
									onChange={(gate) =>
										change({
											gate,
											autoAccept: gate === 'auto',
											...(outline ? { confirmIllustrations: secondary } : {}),
											...(visual ? { confirmCharacters: secondary } : {}),
											...(ctx && gate === 'manual'
												? { pauseAfter: false }
												: {}),
										})
									}
								/>
							</div>
						)}
						{(outline || visual) && (
							<div className={s.field}>
								<span>{outline ? t('确认插图') : t('确认主要角色')}</span>
								<Toggle
									aria-label={outline ? t('确认插图') : t('确认主要角色')}
									on={secondary}
									onChange={(flag) =>
										change(
											outline
												? { confirmIllustrations: flag }
												: { confirmCharacters: flag },
										)
									}
								/>
							</div>
						)}
						{(review || visual || paint || custom) && (
							<div className={s.field}>
								<span>{review ? t('计划返修次数') : t('返修上限')}</span>
								<div className={s.number}>
									<NumberInput
										ariaLabel={review ? t('计划返修次数') : t('返修上限')}
										min={0}
										value={retries}
										onChange={(maxRetries) => {
											if (
												maxRetries !== undefined &&
												Number.isInteger(maxRetries) &&
												maxRetries >= 0
											)
												change({
													maxRetries,
													...(review
														? { maxReviewRounds: maxRetries + 1 }
														: {}),
												})
										}}
									/>
								</div>
							</div>
						)}
						{!publication && !playtest && (
							<div className={s.field}>
								<span>{t('失败处理')}</span>
								{allowed.length === 1 ? (
									<span>{policies[allowed[0]]}</span>
								) : (
									<SegmentedTabs
										ariaLabel={t('失败处理')}
										items={allowed.map((value) => ({
											value,
											label: policies[value],
										}))}
										value={failure}
										onChange={(failurePolicy) => change({ failurePolicy })}
									/>
								)}
							</div>
						)}
						{(publication || (ctx && !manual)) && (
							<div className={s.field}>
								<span>{t('完成后停顿')}</span>
								<Toggle
									aria-label={t('完成后停顿')}
									on={!!step.pauseAfter && (!publication || step.enabled)}
									onChange={(pauseAfter) =>
										change({
											pauseAfter,
											...(publication ? { enabled: true } : {}),
										})
									}
								/>
							</div>
						)}
						{step.pauseAfter && (publication || ctx) && (
							<Field label={t('停顿备注')}>
								<TextInput
									value={step.pauseNote ?? ''}
									onChange={(pauseNote) => change({ pauseNote })}
								/>
							</Field>
						)}
						{custom && ctx && (
							<div className={s.field}>
								<span>{t('检查位置')}</span>
								<Select
									aria-label={t('检查位置')}
									value={String(ctx.index)}
									options={pipeline.map((_, i) => {
										const before = without[i - 1]
										return {
											value: String(i),
											label: before
												? t('在「{{name}}」之后', {
														name: before.requirement || stepName(before.stepId),
													})
												: t('逐章制作开始时'),
											disabled: !validOrder([...preparation, ...atPosition(i)]),
										}
									})}
									onChange={(position) => reorder(atPosition(Number(position)))}
								/>
							</div>
						)}
						{ctx && (
							<div className={s.actions}>
								<Button
									icon={Plus}
									variant="ghost"
									onClick={() => insert(index + 1)}
								>
									{t('在此后插入检查')}
								</Button>
								{custom && (
									<>
										<Button
											variant="ghost"
											icon={Copy}
											onClick={() => insert(index + 1, step)}
										>
											{t('复制检查')}
										</Button>
										<Button
											variant="ghost"
											icon={Trash2}
											disabled={!validOrder(removed)}
											onClick={() => {
												edit(removed)
												show('')
											}}
										>
											{t('删除检查')}
										</Button>
									</>
								)}
							</div>
						)}
					</div>
				)}
			</div>
		)
	}

	return (
		<>
			<div className={form.group}>
				<div className={s.toolbar}>
					{scope ? (
						<div className={s.scope}>
							<span>{t('应用范围')}</span>
							{scope}
						</div>
					) : (
						<span className={form.settingName}>{t('全局默认')}</span>
					)}
					<div className={s.presets}>
						<Presets catalog={catalog} value={name} onChange={choose} />
						{pending?.steps && name !== 'custom' && (
							<span className={s.changed}>{t('自定义')}</span>
						)}
					</div>
					<div className={form.inline}>
						<Button variant="ghost" icon={ArrowRight} onClick={onEditDefaults}>
							{pace === 'write_volume_then_paint'
								? t('全卷写完再画')
								: t('逐章制作')}{' '}
							· {workId ? t('作品设置') : t('创作默认')}
						</Button>
						<Button
							variant="ghost"
							icon={Save}
							disabled={!canName}
							onClick={() => open(true)}
						>
							{t('另存预设')}
						</Button>
					</div>
				</div>
				{!pending && !chapter && catalog.differences?.length ? (
					<div className={form.muted}>
						{t('与预设不同')} ·{' '}
						{[...new Set(catalog.differences.map(stepName))].join(' · ')}
					</div>
				) : null}
			</div>
			{prep.length > 0 && (
				<Group title={t('准备与首章')}>
					{prep.map((step) => renderStep(step))}
				</Group>
			)}
			<section className={form.group}>
				<header className={form.between}>
					<h3 className={form.heading}>{t('逐章制作')}</h3>
					<Button
						icon={Plus}
						onClick={() =>
							insert(publish ? steps.indexOf(publish) : steps.length)
						}
					>
						{t('添加自定义检查')}
					</Button>
				</header>
				<div className={form.fields}>
					<SortableList
						className={s.list}
						items={pipeline}
						getId={(step) => step.stepId}
						onReorder={reorder}
						ariaLabel={t('逐章制作')}
						renderItem={renderStep}
					/>
					{publish && renderStep(publish)}
				</div>
			</section>
			<Modal
				open={modal}
				title={t('另存预设')}
				closeDisabled={busy}
				onClose={() => open(false)}
				footer={
					<Button
						variant="primary"
						loading={busy}
						disabled={
							!newName.trim() ||
							newName.trim() === 'custom' ||
							catalog.presets.some((p) => p.name === newName.trim())
						}
						onClick={() => void run(saveAs)}
					>
						{t('另存预设')}
					</Button>
				}
			>
				<Field label={t('预设名称')}>
					<TextInput value={newName} onChange={rename} />
				</Field>
			</Modal>
		</>
	)
}
