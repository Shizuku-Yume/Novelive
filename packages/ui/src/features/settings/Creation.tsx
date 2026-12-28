import {
	type CardChange,
	type CommandOutput,
	commandError,
	type MaskedConfig,
	type RoleRuleDto,
	type RuleRoleDto,
	ruleRoles,
	type WorkSettingsV2Patch,
	type WorkStyleReference,
} from '@novelive/creator/contract'
import { Pencil, Plus, Sparkles, Trash2 } from 'lucide-react'
import { type ReactNode, useEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { localeNames } from '../../i18n'
import {
	ActionCard,
	Banner,
	Button,
	Checkbox,
	ColorInput,
	ConfirmDialog,
	CREW_ROLE_META,
	Field,
	FollowGlobalField,
	IconButton,
	KvRow,
	ListRow,
	SegmentedTabs,
	Select,
	Spinner,
	StatusTag,
	Textarea,
	TextInput,
	Toggle,
} from '../../kit'
import type { LibrarySelection } from '../library'
import { AutoImageReview } from './AutoImageReview'
import { call } from './api'
import { finishWorkSave, useSettingsDraft } from './drafts'
import { presetName, writerPresetOptions } from './labels'
import { MusicLibrary } from './MusicLibrary'
import {
	Choice,
	Group,
	type PreferencesProps,
	useHeaderSave,
	useOperation,
} from './Preferences'
import s from './Preferences.module.css'
import { TextEditor } from './TextEditor'
import { Presets } from './Workflow'

type Values = NonNullable<MaskedConfig['creationDefaults']>
type Work = CommandOutput<'workSettings.get'>
function defaults(config: MaskedConfig): Required<Values> {
	return {
		adaptation: 'balanced',
		stagingDensity: 'standard',
		language: 'zh-CN',
		requirements: '',
		outputResolution: '2K',
		fidelityReview: true,
		styleReview: false,
		batchingMode: 'chapter_by_chapter',
		workflowPreset: 'default',
		customMarks: {},
		...config.creationDefaults,
	}
}
type FieldProps = {
	config: MaskedConfig
	work?: Work
	draft: WorkSettingsV2Patch
	set: (patch: WorkSettingsV2Patch) => void
}
function fieldRenderer({ config, work, draft, set }: FieldProps) {
	const global = defaults(config)
	return function render<K extends keyof Values>(
		key: K,
		label: string,
		format: (v: Required<Values>[K]) => string,
		control: (
			value: Required<Values>[K],
			change: (value: Required<Values>[K]) => void,
		) => ReactNode,
	) {
		const base = global[key]
		const follows = draft.followGlobal?.includes(key)
		const value = (
			follows ? base : (draft[key] ?? work?.overrides[key] ?? base)
		) as Required<Values>[K]
		const input = control(value, (next) => set({ ...draft, [key]: next }))
		if (!work)
			return (
				<KvRow className={s.formRow} label={label} labelWidth="wide">
					<div className={s.end}>{input}</div>
				</KvRow>
			)
		return (
			<FollowGlobalField
				className={s.formRow}
				key={key}
				testId={'work-' + key}
				label={label}
				globalValue={format(base)}
				isCustom={
					!follows &&
					(draft[key] !== undefined || work.overrides[key] !== undefined)
				}
				onModeChange={(own) => {
					const next = { ...draft }
					delete next[key]
					const remaining = draft.followGlobal?.filter((k) => k !== key) ?? []
					set(
						own
							? { ...next, [key]: value, followGlobal: remaining }
							: { ...next, followGlobal: [...remaining, key] },
					)
				}}
			>
				{input}
			</FollowGlobalField>
		)
	}
}
function Fields(props: FieldProps & { workId?: string }) {
	const render = fieldRenderer(props)
	const { t } = useTranslation('settings')
	const [catalog, load] = useState<CommandOutput<'workflow.presets.list'>>()
	useEffect(() => {
		void call('workflow.presets.list', {}).then(load)
	}, [])
	const adaptation = {
		faithful: t('忠实'),
		balanced: t('均衡'),
		condensed: t('精简'),
	}
	const density = {
		loose: t('疏朗'),
		standard: t('标准'),
		aggressive: t('密集'),
	}
	const mode = {
		chapter_by_chapter: t('逐章制作'),
		write_volume_then_paint: t('全卷写完再画'),
	}
	const bool = (key: 'fidelityReview' | 'styleReview', label: string) =>
		render(
			key,
			label,
			(b) => (b ? t('开启') : t('关闭')),
			(value, change) => (
				<Toggle aria-label={label} on={value} onChange={change} />
			),
		)
	return (
		<>
			<Group title={t('改编')}>
				{render(
					'adaptation',
					t('改编方向'),
					(v) => adaptation[v],
					(value, onChange) => (
						<Choice
							label={t('改编方向')}
							value={value}
							options={adaptation}
							onChange={onChange}
						/>
					),
				)}
				{render(
					'language',
					t('目标语言'),
					(v) => localeNames[v as keyof typeof localeNames] ?? v,
					(value, onChange) => (
						<Choice
							label={t('目标语言')}
							value={value}
							options={localeNames}
							onChange={onChange}
						/>
					),
				)}
				{render(
					'stagingDensity',
					t('演出密度'),
					(v) => density[v],
					(value, onChange) => (
						<Choice
							label={t('演出密度')}
							value={value}
							options={density}
							onChange={onChange}
						/>
					),
				)}
				{render(
					'requirements',
					t('改编要求'),
					(v) => v || t('未填写'),
					(value, onChange) => (
						<TextEditor
							label={t('改编要求')}
							title={t('编辑改编要求')}
							status={value.trim() || t('未填写')}
							value={value}
							fallback=""
							optional
							placeholder={t(
								'想保留的情节、人物称呼、叙事节奏……编剧和审稿都会照着做。',
							)}
							onChange={onChange}
						/>
					),
				)}
			</Group>
			<Group title={t('制作')}>
				{render(
					'outputResolution',
					t('输出分辨率'),
					(v) => v,
					(value, onChange) => (
						<Choice
							label={t('输出分辨率')}
							value={value}
							options={{ '2K': '2K', '4K': '4K' }}
							onChange={onChange}
						/>
					),
				)}
				{catalog &&
					render(
						'workflowPreset',
						t('流程预设'),
						presetName,
						(value, onChange) => (
							<Presets value={value} catalog={catalog} onChange={onChange} />
						),
					)}
				{render(
					'batchingMode',
					t('制作节奏'),
					(v) => mode[v],
					(value, onChange) => (
						<Choice
							label={t('制作节奏')}
							value={value}
							options={mode}
							onChange={onChange}
						/>
					),
				)}
			</Group>
			<Group title={t('审稿')}>
				{bool('fidelityReview', t('忠实度检查'))}
				{bool('styleReview', t('文风审稿'))}
				{props.workId && (
					<AutoImageReview key={props.workId} workId={props.workId} />
				)}
			</Group>
		</>
	)
}
export function Creation({ config, save }: PreferencesProps) {
	const [draft = {}, set] = useSettingsDraft('creation')
	useHeaderSave({
		dirty: Object.keys(draft).length > 0,
		reset: () => set(undefined),
		save: async () => {
			await save({ creationDefaults: draft })
			set(undefined)
		},
	})
	return <Fields config={config} draft={draft} set={set} />
}
function useWork(workId: string, section: 'work' | 'appearance') {
	const [conflict, setConflict] = useState(false)
	const [work, load] = useState<Work>()
	const [pending, update] = useSettingsDraft('work', workId, section)
	const latestPending = useRef(pending)
	latestPending.current = pending
	const draft = pending?.patch ?? {}
	const set = (patch: WorkSettingsV2Patch) => {
		if (work) update({ patch, revision: pending?.revision ?? work.revision })
	}
	const reset = () => {
		update(undefined)
		setConflict(false)
	}
	useEffect(() => {
		void call('workSettings.get', { workId }).then(load)
	}, [workId])
	async function save() {
		if (pending) {
			try {
				const saved = await call('workSettings.save', {
					workId,
					revision: pending.revision,
					patch: pending.patch,
				})
				load(saved)
				finishWorkSave(workId, pending, saved.revision)
				setConflict(false)
			} catch (error) {
				if (!commandError.check(error) || error.code !== 'stale_revision')
					throw error
				const fresh = await call('workSettings.get', { workId })
				const current = latestPending.current
				if (current) {
					const patch = { ...current.patch }
					if (work && patch.customMarks) {
						const before = work.settings.customMarks
						const ours = patch.customMarks
						const merged = { ...fresh.settings.customMarks }
						for (const key of new Set([
							...Object.keys(before),
							...Object.keys(ours),
						])) {
							const old = before[key]
							const changed = ours[key]
							if (!changed) delete merged[key]
							else if (!old) merged[key] = changed
							else if (
								old.css !== changed.css ||
								old.perChar !== changed.perChar
							) {
								merged[key] = {
									...(merged[key] ?? old),
									...(old.css !== changed.css ? { css: changed.css } : {}),
									...(old.perChar !== changed.perChar
										? { perChar: changed.perChar }
										: {}),
								}
							}
						}
						patch.customMarks = merged
					}
					update({ patch, revision: fresh.revision })
				}
				load(fresh)
				setConflict(true)
				throw error
			}
		}
	}
	return { work, draft, set, reset, save, load, conflict }
}
function useBook(workId: string) {
	const [book, set] =
		useState<CommandOutput<'crew.series'>['volumes'][number]['works'][number]>()
	useEffect(() => {
		void call('crew.series', { workId }).then((series) =>
			set(
				series.volumes.flatMap((v) => v.works).find((w) => w.workId === workId),
			),
		)
	}, [workId])
	return { book, set }
}
export function WorkPreferences({
	config,
	work: entry,
	onSelectWork,
}: PreferencesProps & {
	work: LibrarySelection
	onSelectWork: (work: LibrarySelection) => void
}) {
	const { t } = useTranslation('settings')
	const {
		work,
		draft,
		set,
		reset,
		save,
		load: setWork,
		conflict,
	} = useWork(entry.workId, 'work')
	const { book, set: updateBook } = useBook(entry.workId)
	const [renameConflict, setRenameConflict] = useState(false)
	const [renameDraft, rename] = useSettingsDraft('title', entry.workId)
	const title = renameDraft?.text
	const [presets, load] = useState<CommandOutput<'writer.presets.list'>>()
	const [preset, select] = useSettingsDraft('writerSelection', entry.workId)
	useEffect(() => {
		void call('writer.presets.list', { workId: entry.workId }).then(load)
	}, [entry.workId])
	const dirty =
		Boolean(work && book) &&
		(Object.keys(draft).length > 0 ||
			title !== undefined ||
			preset !== undefined)
	const invalidTitle = Boolean(book && !(title ?? book.title).trim())
	useHeaderSave(
		work && book
			? {
					dirty,
					disabled: invalidTitle,
					reset: () => {
						reset()
						rename(undefined)
						setRenameConflict(false)
						select(undefined)
					},
					save: async () => {
						await save()
						if (renameDraft && renameDraft.text.trim() !== book.title) {
							const result = await call('work.rename', {
								workId: entry.workId,
								expectedOutlineRevision: renameDraft.revision,
								title: renameDraft.text.trim(),
							}).catch(async (error: unknown) => {
								if (
									commandError.check(error) &&
									error.code === 'stale_revision'
								) {
									const series = await call('crew.series', {
										workId: entry.workId,
									})
									const fresh = series.volumes
										.flatMap((v) => v.works)
										.find((w) => w.workId === entry.workId)
									if (fresh) {
										updateBook(fresh)
										rename({ ...renameDraft, revision: fresh.outlineRevision })
										setRenameConflict(true)
									}
								}
								throw error
							})
							updateBook({ ...book, ...result })
							onSelectWork({ ...entry, title: result.title })
						}
						rename(undefined)
						setRenameConflict(false)
						if (preset !== undefined) {
							await call('writer.presets.select', {
								workId: entry.workId,
								id: preset || null,
							})
							setWork(await call('workSettings.get', { workId: entry.workId }))
							load(await call('writer.presets.list', { workId: entry.workId }))
							select(undefined)
						}
					},
				}
			: null,
	)
	if (!work || !book) return <Spinner />
	return (
		<>
			{(conflict || renameConflict) && (
				<Banner kind="warning">
					{t('已刷新作品设置，并保留你的输入。核对后再保存。')}
				</Banner>
			)}
			<Group>
				<KvRow className={s.formRow} label={t('作品名称')} labelWidth="wide">
					<TextInput
						aria-label={t('作品名称')}
						value={title ?? book.title}
						onChange={(text) =>
							rename({
								text,
								revision: renameDraft?.revision ?? book.outlineRevision,
							})
						}
					/>
				</KvRow>
				{presets && presets.presets.length > 0 && (
					<KvRow className={s.formRow} label={t('编剧预设')} labelWidth="wide">
						<Select
							aria-label={t('编剧预设')}
							value={preset ?? presets.overrideId ?? ''}
							options={writerPresetOptions(presets, true)}
							onChange={select}
						/>
					</KvRow>
				)}
			</Group>
			<MusicLibrary key={entry.workId} workId={entry.workId} />
			<Fields
				workId={entry.workId}
				config={config}
				work={work}
				draft={draft}
				set={set}
			/>
		</>
	)
}
export function WorkAppearance({
	workId,
	config,
}: PreferencesProps & { workId: string }) {
	const { t } = useTranslation('settings')
	const { work, draft, set, reset, save, conflict } = useWork(
		workId,
		'appearance',
	)
	const [name = '', rename] = useSettingsDraft('mark', workId)
	const [reference, select] = useState<WorkStyleReference>()
	const [styles, load] = useState<CommandOutput<'styleLibrary.list'>['styles']>(
		[],
	)
	const { run, busy } = useOperation()
	useEffect(() => {
		void call('styleLibrary.list', {}).then(({ styles }) =>
			load(styles.filter((item) => item.status === 'ready')),
		)
		void call('styleLibrary.workReference', { workId }).then(
			select,
			(error) => {
				if (!commandError.check(error) || error.code !== 'not_found')
					throw error
			},
		)
	}, [workId])
	useHeaderSave(
		work
			? {
					dirty: Object.keys(draft).length > 0,
					reset: () => {
						reset()
						rename(undefined)
					},
					save,
				}
			: null,
	)
	if (!work) return <Spinner />
	const accent =
		draft.accent === undefined ? work.settings.accent : draft.accent
	const base = defaults(config).customMarks
	const marks = draft.customMarks ?? work.overrides.customMarks ?? base
	const update = (key: string, values: Partial<(typeof marks)[string]>) =>
		set({
			...draft,
			customMarks: {
				...marks,
				[key]: { ...(marks[key] ?? { css: '', perChar: false }), ...values },
			},
		})
	return (
		<>
			{conflict && (
				<Banner kind="warning">
					{t('已刷新作品设置，并保留你的输入。核对后再保存。')}
				</Banner>
			)}
			<Group title={t('画风参考')}>
				<ListRow
					leading={<Sparkles size={16} />}
					title={t('自由创作')}
					selected={!reference}
					trailing={
						!reference ? (
							<StatusTag tone="success">{t('当前默认')}</StatusTag>
						) : undefined
					}
				/>
				{reference && (
					<ListRow
						title={reference.name}
						subtitle={[
							reference.description,
							...reference.negativePrompts,
						].join(' · ')}
						selected
						trailing={<StatusTag tone="success">{t('本作已选')}</StatusTag>}
					/>
				)}
				{styles
					.filter(
						(style) =>
							style.id !== reference?.styleId ||
							style.version !== reference.version ||
							style.name !== reference.name ||
							(style.userDescription || style.generatedDescription) !==
								reference.description ||
							style.negativePrompts.join(' · ') !==
								reference.negativePrompts.join(' · '),
					)
					.map((style) => (
						<ListRow
							key={style.id}
							title={style.name}
							subtitle={[
								style.userDescription || style.generatedDescription,
								...style.negativePrompts,
							].join(' · ')}
							trailing={
								<Button
									disabled={busy}
									onClick={() =>
										void run(async () =>
											select(
												await call('styleLibrary.selectForWork', {
													workId,
													styleId: style.id,
												}),
											),
										)
									}
								>
									{t('用于本作')}
								</Button>
							}
						/>
					))}
				{!reference && !styles.length && (
					<ListRow
						title={t('暂无可用画风')}
						subtitle={t('请先在画风库确认样本，再回来选择。')}
					/>
				)}
			</Group>
			<Group title={t('作品外观')}>
				<KvRow className={s.formRow} label={t('主色')} labelWidth="wide">
					<div className={s.between}>
						<div className={s.inline}>
							<ColorInput
								aria-label={t('主色')}
								value={accent ?? '#5a7a99'}
								onChange={(accent) => set({ ...draft, accent })}
							/>
							<span className={s.muted}>{accent ?? t('从主视觉派生')}</span>
						</div>
						<Button
							disabled={!accent}
							onClick={() => set({ ...draft, accent: null })}
						>
							{t('恢复派生取色')}
						</Button>
					</div>
				</KvRow>
			</Group>
			<Group title={t('自定义标记')}>
				{Object.entries(marks).map(([key, mark]) => (
					<div className={s.markRow} key={key}>
						<div className={s.between}>
							<strong>{key}</strong>
							<div className={s.inline}>
								<Checkbox
									checked={mark.perChar}
									label={t('逐字应用')}
									onChange={(perChar) => update(key, { perChar })}
								/>
								<IconButton
									icon={Trash2}
									label={t('删除标记')}
									onClick={() => {
										const next = { ...marks }
										delete next[key]
										set({ ...draft, customMarks: next })
									}}
								/>
							</div>
						</div>
						<Textarea
							aria-label={t('样式声明')}
							placeholder={t('填写 CSS 样式声明')}
							value={mark.css}
							onChange={(css) => update(key, { css })}
						/>
					</div>
				))}
				<div className={s.markRow}>
					<div className={s.inline}>
						<TextInput
							className={s.grow}
							aria-label={t('标记名称')}
							value={name}
							placeholder={t('标记名称')}
							onChange={rename}
						/>
						<Button
							icon={Plus}
							disabled={!name.trim() || name.trim() in marks}
							onClick={() => {
								update(name.trim(), {})
								rename(undefined)
							}}
						>
							{t('添加标记')}
						</Button>
					</div>
				</div>
			</Group>
		</>
	)
}
export function WorkRules({ workId }: { workId: string }) {
	const { t } = useTranslation('settings')
	const [rules, set] = useState<RoleRuleDto[]>([])
	const [scopeFilter, setScopeFilter] = useState<'all' | 'work' | 'chapter'>(
		'all',
	)
	const [adding, setAdding] = useSettingsDraft('rule', workId)
	const ruleEditor = useRef<HTMLTextAreaElement>(null)
	const editButton = useRef<HTMLButtonElement | null>(null)
	const [source, showSource] = useState<{
		entryId: string
		change: CardChange
	}>()
	const [remove, ask] = useState<RoleRuleDto>()
	const { book } = useBook(workId)
	const { busy, run } = useOperation()
	useEffect(() => {
		if (adding?.ruleId) ruleEditor.current?.focus()
		else if (!busy && editButton.current) {
			editButton.current.focus()
			editButton.current = null
		}
	}, [adding?.ruleId, busy])
	useEffect(() => {
		void call('crew.rules.list', { workId }).then((result) => set(result.rules))
	}, [workId])
	const label = (role: RuleRoleDto) =>
		role === 'all' ? t('全组') : CREW_ROLE_META[role].label
	const chapters = book?.chapters ?? []
	const visibleRules = rules.filter((rule) =>
		scopeFilter === 'all'
			? true
			: scopeFilter === 'work'
				? !rule.scopeChapterId
				: Boolean(rule.scopeChapterId),
	)
	const learned = visibleRules.filter((rule) => rule.firstChapterEdit)
	const ordinary = visibleRules.filter((rule) => !rule.firstChapterEdit)
	function ruleRow(rule: RoleRuleDto) {
		const edit = rule.firstChapterEdit
		const version =
			edit &&
			t('{{chapter}} · 第 {{revision}} 版', {
				chapter:
					chapters.find((c) => c.chapterId === edit.chapterId)?.title ??
					t('首章'),
				revision: edit.revision,
			})
		const current =
			edit && source?.entryId === edit.entryId ? source.change : undefined
		return (
			<div key={rule.ruleId} data-testid={edit ? 'learned-rule' : 'work-rule'}>
				<ListRow
					className={s.ruleRow}
					title={<span className={s.lines}>{rule.text}</span>}
					subtitle={[
						label(rule.role),
						chapters.find((c) => c.chapterId === rule.scopeChapterId)?.title ??
							t('全作'),
						version,
					]
						.filter(Boolean)
						.join(' · ')}
					trailing={
						<div className={s.inline}>
							{edit && (
								<Button
									variant="ghost"
									disabled={busy}
									onClick={() => {
										if (current) {
											showSource(undefined)
											return
										}
										void run(async () => {
											const { entries } = await call('session.get', {
												workId,
												sessionId: edit.sessionId,
												aroundEntryId: edit.entryId,
												limit: 1,
											})
											const change = entries[0]?.card?.change
											if (!change) throw new Error(t('未找到这次修改的记录。'))
											showSource({ entryId: edit.entryId, change })
										})
									}}
								>
									{current ? t('收起改动') : t('查看改动')}
								</Button>
							)}
							<Toggle
								aria-label={t('启用规则')}
								on={rule.enabled}
								onChange={(enabled) =>
									void run(async () => {
										const result = await call('crew.rules.update', {
											workId,
											ruleId: rule.ruleId,
											enabled,
										})
										set(rules.map((r) => (r === rule ? result.rule : r)))
									})
								}
							/>
							<IconButton
								icon={Pencil}
								label={t('编辑规则')}
								disabled={busy || !!adding}
								onClick={(event) => {
									editButton.current = event.currentTarget
									setAdding({
										ruleId: rule.ruleId,
										role: rule.role,
										chapterId: rule.scopeChapterId ?? '',
										text: rule.text,
									})
								}}
							/>
							<IconButton
								icon={Trash2}
								label={t('删除规则')}
								disabled={busy || adding?.ruleId === rule.ruleId}
								onClick={() => ask(rule)}
							/>
						</div>
					}
				/>
				{current && (
					<ActionCard
						testId="rule-change"
						title={version}
						beforeLabel={t('修改前')}
						afterLabel={t('修改后')}
						beforeText={current.before ?? ''}
						afterText={current.after}
					/>
				)}
			</div>
		)
	}
	return (
		<>
			<div className={s.between}>
				<SegmentedTabs
					ariaLabel={t('规则范围')}
					value={scopeFilter}
					onChange={setScopeFilter}
					items={[
						{ value: 'all', label: t('全部') },
						{ value: 'work', label: t('全作规则') },
						{ value: 'chapter', label: t('章节规则') },
					]}
				/>
				{!adding && (
					<Button
						icon={Plus}
						variant="secondary"
						onClick={() => setAdding({ role: 'all', chapterId: '', text: '' })}
					>
						{t('添加规则')}
					</Button>
				)}
			</div>
			{adding && (
				<Group title={adding.ruleId ? t('编辑规则') : t('新增规则')}>
					<div className={s.cardPad}>
						<div className={s.group}>
							<div className={s.pair}>
								<Field label={t('适用职务')}>
									<Select
										value={adding.role}
										options={ruleRoles.map((value) => ({
											value,
											label: label(value),
										}))}
										onChange={(role) => setAdding({ ...adding, role })}
									/>
								</Field>
								<Field label={t('适用章节')}>
									<Select
										value={adding.chapterId}
										options={[
											{ value: '', label: t('全作') },
											...chapters.map((c) => ({
												label: c.title,
												value: c.chapterId,
											})),
										]}
										onChange={(chapterId) =>
											setAdding({ ...adding, chapterId })
										}
									/>
								</Field>
							</div>
							<Textarea
								ref={ruleEditor}
								aria-label={t('规则内容')}
								placeholder={t('把首章修改或其他创作要求写成规则。')}
								value={adding.text}
								onChange={(text) => setAdding({ ...adding, text })}
							/>
							<div className={s.end}>
								<Button variant="ghost" onClick={() => setAdding(undefined)}>
									{t('取消')}
								</Button>
								<Button
									variant="primary"
									loading={busy}
									disabled={!adding.text.trim()}
									onClick={() =>
										void run(async () => {
											const input = {
												workId,
												role: adding.role,
												scopeChapterId: adding.chapterId || null,
												text: adding.text.trim(),
											}
											const { rule } = adding.ruleId
												? await call('crew.rules.update', {
														...input,
														ruleId: adding.ruleId,
													})
												: await call('crew.rules.add', input)
											set(
												adding.ruleId
													? rules.map((r) =>
															r.ruleId === rule.ruleId ? rule : r,
														)
													: [...rules, rule],
											)
											if (scopeFilter !== 'all')
												setScopeFilter(rule.scopeChapterId ? 'chapter' : 'work')
											setAdding(undefined)
										})
									}
								>
									{t('保存规则')}
								</Button>
							</div>
						</div>
					</div>
				</Group>
			)}
			{learned.length > 0 && (
				<Group title={t('从首章修改学到')}>{learned.map(ruleRow)}</Group>
			)}
			{(ordinary.length > 0 || !learned.length) && (
				<Group title={t('本作规则')}>
					{!ordinary.length && (
						<div className={s.cardPad}>
							<Banner>{t('暂无规则。选定职务或章节即可添加。')}</Banner>
						</div>
					)}
					{ordinary.map(ruleRow)}
				</Group>
			)}
			<ConfirmDialog
				danger
				open={!!remove}
				title={t('删除规则')}
				message={remove?.text}
				onCancel={() => ask(undefined)}
				busy={busy}
				onConfirm={() =>
					void run(async () => {
						if (!remove) return
						await call('crew.rules.remove', { workId, ruleId: remove.ruleId })
						set(rules.filter((r) => r !== remove))
						ask(undefined)
					})
				}
			/>
		</>
	)
}
