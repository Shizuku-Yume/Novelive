import type {
	CommandOutput,
	MaskedConfig,
	MaskedModelProvider,
	ModelProvider,
	ModelRef,
	ModelSlot,
	ProviderModel,
	RoleModelBinding,
	TextSlot,
} from '@novelive/creator/contract'
import { commandError, roleModelDefaults } from '@novelive/creator/contract'
import {
	ArrowRight,
	Bot,
	Check,
	CircleAlert,
	Download,
	Eye,
	Feather,
	Image,
	KeyRound,
	Pencil,
	Plug,
	PlugZap,
	Plus,
	Server,
	Trash2,
} from 'lucide-react'
import { useEffect, useRef, useState } from 'react'
import { humanizeError } from '../../format/errors'
import {
	assignedSlotsForModel,
	findAssignedModel,
	formatTokenCount,
	hasWorkingTextModel,
	modelDisplayName,
	textSlotOrder,
	toUpdateProvider,
	toUpdateProviders,
} from '../../format/models'
import { scoped } from '../../i18n'
import {
	Banner,
	Button,
	Checkbox,
	ConfirmDialog,
	CREW_ROLE_IDS,
	CREW_ROLE_META,
	EmptyState,
	Field,
	IconButton,
	ListRow,
	Modal,
	NumberInput,
	Pane,
	ReadingColumn,
	ScrollArea,
	SegmentedTabs,
	Select,
	StatusTag,
	StatusWord,
	TextInput,
	useToast,
} from '../../kit'
import { call } from './api'
import { useSettingsDraft } from './drafts'
import { ImageFields, ImageSummary, modelEntry, modelKind } from './ModelsImage'
import { levelNames, ThinkingLevels, ThinkingSelect } from './ModelsThinking'
import {
	Choice,
	type PreferencesProps,
	Row,
	Save,
	Switch,
	useHeaderSave,
	useOperation,
} from './Preferences'
import s from './Preferences.module.css'
import { type Catalog, providerCatalog } from './providerCatalog'

const t = scoped('settings')
const wireFormats = {
	'openai-completions': 'OpenAI Chat Completions',
	'openai-responses': 'OpenAI Responses',
	'anthropic-messages': 'Anthropic Messages',
}
const slots = () => ({
	fast: t('快速模型'),
	main: t('主模型'),
	writing: t('写作模型'),
	visual: t('视觉模型'),
	image: t('图片模型'),
})
function target(value: RoleModelBinding) {
	return typeof value === 'object' && 'slot' in value ? value.slot : value
}
function slotRoles(config: MaskedConfig, slot: ModelSlot) {
	if (slot === 'image') return t('画师出图')
	const names = CREW_ROLE_IDS.filter(
		(role) =>
			target(config.production.roleModels[role] ?? roleModelDefaults[role]) ===
			slot,
	).map((role) => CREW_ROLE_META[role].label)
	if (
		target(
			config.production.roleModels.painterVariant ??
				roleModelDefaults.painterVariant,
		) === slot
	)
		names.push(t('画师差分'))
	return names.length ? names.join(t('、')) : t('未绑定职务')
}
const slotIcons: Record<ModelSlot, typeof Bot> = {
	fast: PlugZap,
	main: Bot,
	writing: Feather,
	visual: Eye,
	image: Image,
}
interface ModelOption {
	ref: ModelRef
	provider: MaskedModelProvider
	model: ProviderModel
	group: string
	label: string
}
function same(a: ModelRef | undefined | null, b: ModelRef) {
	return a?.modelId === b.modelId && a.providerId === b.providerId
}
function list(config: MaskedConfig): ModelOption[] {
	return config.providers.flatMap((p) =>
		p.models.map((model) => ({
			ref: { providerId: p.id, modelId: model.id },
			provider: p,
			model,
			group: p.name,
			label:
				(config.providers.length > 1 ? p.name + ' · ' : '') +
				modelDisplayName(model),
		})),
	)
}
export function bindingLabel(
	config: MaskedConfig,
	value: RoleModelBinding | null | undefined,
) {
	if (!value) return t('沿用常规模型')
	const binding = target(value)
	const direct =
		typeof binding === 'string'
			? undefined
			: list(config).find((item) => same(binding, item.ref))
	const name =
		typeof binding === 'string'
			? slots()[binding]
			: (direct?.label ?? t('模型已移除'))
	const level = typeof value === 'object' && value.thinkingLevel
	return level ? name + ' · ' + t('思考量') + ' ' + levelNames()[level] : name
}
export function Binding({
	config,
	label,
	value,
	change,
	empty,
	recovery,
}: {
	config: MaskedConfig
	label: string
	value?: RoleModelBinding | null
	empty?: string
	recovery?: { vision: boolean; minContext?: number }
	change: (value: RoleModelBinding | null) => void
}) {
	const candidates = list(config).filter(
		({ provider, model }) =>
			model.kind === 'text' &&
			(!recovery ||
				(Boolean(provider.apiKeyMasked && provider.baseUrl) &&
					(!recovery.vision || model.vision === true) &&
					(recovery.minContext === undefined ||
						(model.contextWindow ?? 0) >= recovery.minContext))),
	)
	const options: {
		binding: TextSlot | ModelRef | null
		label: string
		group?: string
	}[] = [
		...(empty ? [{ binding: null, label: empty }] : []),
		...(recovery ? [] : textSlotOrder).map((slot) => ({
			binding: slot,
			label: t('跟随{{name}}', { name: slots()[slot] }),
			group: t('模型槽位'),
		})),
		...candidates.map(({ ref, label, group }) => ({
			binding: ref,
			label,
			group,
		})),
	]
	const current = value ? target(value) : null
	const index = options.findIndex(({ binding }) =>
		current && typeof current === 'object'
			? binding && typeof binding === 'object' && same(current, binding)
			: current === binding,
	)
	const choice = options[index]?.binding
	const selected =
		typeof choice === 'string'
			? findAssignedModel(config, choice)
			: candidates.find((item) => same(choice, item.ref))
	const level =
		value && typeof value === 'object' ? value.thinkingLevel : undefined
	return (
		<div className={s.bindingControls}>
			<Select
				aria-label={label}
				value={String(index)}
				options={options.map(({ label, group }, i) => ({
					label,
					value: String(i),
					group,
				}))}
				onChange={(id) => change(options[Number(id)].binding)}
			/>
			{/* 跟随槽位时思考量也跟着槽位；以前单独改过的仍显示，好让人改回去。 */}
			{choice && selected && (typeof choice === 'object' || level) && (
				<ThinkingSelect
					label={label}
					model={selected.model}
					provider={selected.provider}
					value={level}
					change={(thinkingLevel) =>
						change(
							!thinkingLevel
								? choice
								: typeof choice === 'string'
									? { slot: choice, thinkingLevel }
									: { ...choice, thinkingLevel },
						)
					}
				/>
			)}
		</div>
	)
}
function Test({
	model,
	reference,
	slot,
	disabled,
}: {
	model: ProviderModel
	reference: ModelRef
	slot?: ModelSlot
	disabled?: boolean
}) {
	const [passed, setPassed] = useState(false)
	const [images, setImages] = useState<CommandOutput<'model.testImage'>>()
	const labels = {
		generate: t('文生图'),
		transparent: t('透明底'),
		edit: t('图片编辑'),
	}
	const { busy, run } = useOperation()
	const trigger = () =>
		void run(async () => {
			setPassed(false)
			if (model.kind === 'image') {
				setImages(undefined)
				setImages(await call('model.testImage', reference))
				return
			}
			await call('model.testText', {
				...(slot && slot !== 'image' ? { slot } : reference),
				vision: slot === 'visual',
			})
			setPassed(true)
		})
	return (
		<>
			<Button
				className={slot ? s.slotTest : undefined}
				variant="ghost"
				icon={Plug}
				loading={busy}
				disabled={disabled}
				onClick={trigger}
			>
				{t('测试')}
			</Button>
			{(images || passed) && (
				<div
					className={slot && passed ? s.slotPassed : s.testResult}
					role="status"
				>
					{passed && (
						<StatusTag size="sm" tone="success">
							{t('通过')}
						</StatusTag>
					)}
					{images &&
						(Object.keys(labels) as (keyof typeof labels)[]).map((k) => {
							const result = images[k]
							return (
								<StatusTag
									key={k}
									size="sm"
									tone={result.ok ? 'success' : 'error'}
								>
									<span className={s.resultText}>
										{labels[k]} ·{' '}
										{result.ok
											? t('通过')
											: result.error.code === 'unsupported'
												? t('不支持')
												: humanizeError(result.error).message}
									</span>
								</StatusTag>
							)
						})}
				</div>
			)}
		</>
	)
}
function SlotRow({
	users,
	slot,
	rows,
	selected,
	choice,
	thinkingLevel,
	reason,
	dirty,
	onSelect,
}: {
	users: string
	slot: ModelSlot
	rows: ModelOption[]
	selected: number
	choice?: ModelOption
	thinkingLevel?: ModelRef['thinkingLevel']
	reason: (model: ProviderModel) => string
	dirty: boolean
	onSelect: (value: ModelRef | null) => void
}) {
	const Icon = slotIcons[slot]
	const invalidReason = choice ? reason(choice.model) : ''
	return (
		<div className={s.slotRow} data-testid={'slot-' + slot}>
			<div className={s.slotMeta}>
				<span className={s.slotIcon} aria-hidden="true">
					<Icon size={19} strokeWidth={1.8} />
				</span>
				<div className={s.fieldLabelStack}>
					<strong>{slots()[slot]}</strong>
					<span className={s.description}>{users}</span>
					{invalidReason ? (
						<span className={s.problem}>
							<CircleAlert size={14} />
							{invalidReason}
						</span>
					) : (
						choice && <span className={s.description}>{choice.model.name}</span>
					)}
				</div>
			</div>
			<div className={s.bindingControls}>
				<Select
					aria-label={slots()[slot]}
					title={choice?.label}
					options={[
						{ label: t('未指定'), value: '-1' },
						...rows.map(({ model, label, group }, i) => ({
							value: String(i),
							group,
							label: label + (reason(model) ? ' · ' + reason(model) : ''),
							disabled: !!reason(model),
						})),
					]}
					value={String(selected)}
					onChange={(id) => onSelect(rows[Number(id)]?.ref ?? null)}
				/>
				{choice && slot !== 'image' && (
					<ThinkingSelect
						label={slots()[slot]}
						model={choice.model}
						provider={choice.provider}
						value={thinkingLevel}
						change={(level) =>
							onSelect(
								level ? { ...choice.ref, thinkingLevel: level } : choice.ref,
							)
						}
					/>
				)}
			</div>
			{choice && (
				<Test
					key={thinkingLevel}
					model={choice.model}
					reference={choice.ref}
					slot={slot}
					disabled={!!invalidReason || dirty}
				/>
			)}
		</div>
	)
}
function Slots({
	config,
	save,
	onProviders,
}: PreferencesProps & { onProviders: () => void }) {
	const [draft = {}, set] = useSettingsDraft('slots')
	const rows = list(config)
	useHeaderSave({
		dirty: Object.keys(draft).length > 0,
		reset: () => set(undefined),
		save: async () => {
			await save({ assignments: draft })
			set(undefined)
		},
	})
	return (
		<>
			{!rows.length && (
				<Banner
					action={<Button onClick={onProviders}>{t('前往供应商')}</Button>}
				>
					{t('请先添加供应商和模型。')}
				</Banner>
			)}
			<section aria-label={t('跨供应商分配')} className={s.fields}>
				{(Object.keys(slots()) as ModelSlot[]).map((slot) => {
					const value = slot in draft ? draft[slot] : config.assignments[slot]
					const selected = rows.findIndex((item) => same(value, item.ref))
					const choice = rows[selected]
					const reason = (model: ProviderModel) =>
						slot === 'image'
							? model.kind !== 'image'
								? t('需要图片模型')
								: ''
							: model.kind !== 'text'
								? t('需要文本模型')
								: slot === 'visual' && !model.vision
									? t('需要识图能力')
									: ''
					return (
						<SlotRow
							key={
								slot + ':' + choice?.ref.providerId + ':' + choice?.ref.modelId
							}
							users={slotRoles(config, slot)}
							slot={slot}
							rows={rows}
							selected={selected}
							choice={choice}
							thinkingLevel={value?.thinkingLevel}
							reason={reason}
							dirty={slot in draft}
							onSelect={(choice) => set({ ...draft, [slot]: choice })}
						/>
					)
				})}
			</section>
		</>
	)
}
function Connection({
	provider,
	firstSampleProvider,
	save,
	close,
	test,
	busy,
}: {
	provider: ModelProvider
	firstSampleProvider?: boolean
	save: (next: ModelProvider) => Promise<void>
	close?: () => void
	test?: { run: () => void; passed: boolean; loading: boolean }
	busy?: boolean
}) {
	const [stored, store] = useSettingsDraft('connection', undefined, provider.id)
	const [adding, change] = useState<Partial<ModelProvider>>()
	const [modelName, setModelName] = useState('')
	const textId = modelName.trim()
	const address = useRef<HTMLInputElement>(null)
	useEffect(() => {
		if (firstSampleProvider) address.current?.focus()
	}, [firstSampleProvider])
	const draft = close ? adding : stored
	const set = close ? change : store
	const v = { ...provider, ...draft }
	const edit = (patch: Partial<ModelProvider>) => set({ ...draft, ...patch })
	const dirty =
		!!modelName ||
		['name', 'baseUrl', 'apiKey', 'format'].some(
			(k) => v[k as keyof ModelProvider] !== provider[k as keyof ModelProvider],
		)
	const url = URL.parse(v.baseUrl)
	const hostname =
		url && ['http:', 'https:'].includes(url.protocol) ? url.hostname : ''
	const validUrl = !!hostname && !url?.username && !url?.password
	return (
		<div className={s.connectionForm}>
			<div className={s.connectionFields}>
				<Field label={t('供应商名称')}>
					<TextInput
						value={firstSampleProvider ? (draft?.name ?? hostname) : v.name}
						placeholder={hostname}
						onChange={(name) => edit({ name })}
					/>
				</Field>
				<Field label={t('接入点格式')}>
					<Select
						value={v.format}
						options={(
							Object.keys(wireFormats) as ModelProvider['format'][]
						).map((value) => ({ value, label: wireFormats[value] }))}
						onChange={(format) => edit({ format, compat: 'auto' })}
					/>
				</Field>
			</div>
			<Field label={t('接口地址')}>
				<TextInput
					ref={address}
					type="url"
					placeholder="https://…/v1"
					aria-invalid={!!v.baseUrl && !validUrl}
					value={v.baseUrl}
					onChange={(baseUrl) => edit({ baseUrl })}
				/>
			</Field>
			<Field label={t('API 密钥')}>
				<TextInput
					type="password"
					autoComplete="new-password"
					value={v.apiKey}
					onFocus={(e) => e.currentTarget.select()}
					onChange={(apiKey) => edit({ apiKey })}
				/>
			</Field>
			{firstSampleProvider && (
				<Field label={t('文字模型 ID')}>
					<TextInput
						value={modelName}
						placeholder={t('留空则获取模型列表')}
						onChange={setModelName}
					/>
				</Field>
			)}
			{v.baseUrl && !validUrl && (
				<span className={s.problem} role="alert">
					{t('请输入 HTTP 或 HTTPS 接口地址。')}
				</span>
			)}
			<div className={s.connectionActions}>
				{test && (
					<Button
						variant="ghost"
						icon={test.passed && !dirty ? Check : Plug}
						loading={test.loading}
						disabled={dirty || busy}
						onClick={test.run}
					>
						{test.passed && !dirty ? t('连接正常') : t('测试连接')}
					</Button>
				)}
				<Save
					dirty={dirty}
					label={
						firstSampleProvider
							? textId
								? t('保存并返回样片')
								: t('保存并获取列表')
							: undefined
					}
					valid={
						validUrl && !busy && (!firstSampleProvider || !!v.apiKey.trim())
					}
					reset={() => {
						set(undefined)
						setModelName('')
					}}
					save={async () => {
						await save({
							...v,
							name: v.name.trim() || hostname,
							baseUrl: v.baseUrl.trim(),
							apiKey: firstSampleProvider ? v.apiKey.trim() : v.apiKey,
							models: textId
								? [
										modelEntry({
											id: crypto.randomUUID(),
											name: textId,
											kind: 'text',
										}),
									]
								: v.models,
						})
						set(undefined)
						close?.()
					}}
				/>
			</div>
		</div>
	)
}
type ModelList = CommandOutput<'model.fetchProviderModels'>['models']
function Fetch({
	provider,
	available,
	close,
	save,
}: {
	provider: MaskedModelProvider
	available: ModelList
	close: () => void
	save: (models: ProviderModel[]) => Promise<void>
}) {
	const [query, search] = useState('')
	const input = useRef<HTMLInputElement>(null)
	useEffect(() => {
		const find = (event: KeyboardEvent) => {
			if (
				!(event.ctrlKey || event.metaKey) ||
				!['k', 'f'].includes(event.key.toLowerCase())
			)
				return
			event.preventDefault()
			event.stopPropagation()
			input.current?.focus()
		}
		input.current?.focus()
		window.addEventListener('keydown', find, true)
		return () => window.removeEventListener('keydown', find, true)
	}, [])
	const [ids, choose] = useState<string[]>([])
	const [kinds, setKinds] = useState<Record<string, 'text' | 'image'>>({})
	const { busy, run } = useOperation()
	const filtered = available.filter((m) =>
		(m.id + ' ' + (m.label ?? '')).toLowerCase().includes(query.toLowerCase()),
	)
	return (
		<Modal
			open
			size="wide"
			title={t('从接口获取')}
			onClose={close}
			closeDisabled={busy}
			footer={
				<div className={s.fetchFooter}>
					<span className={s.muted}>
						{provider.name} ·{' '}
						{t('已选 {{count}} 个模型', { count: ids.length })}
					</span>
					<div className={s.inline}>
						<Button variant="ghost" disabled={busy} onClick={close}>
							{t('取消')}
						</Button>
						<Button
							variant="primary"
							loading={busy}
							disabled={!ids.length}
							onClick={() =>
								void run(async () => {
									// 按勾选的先后：先选的先派上用场。
									const next = ids
										.flatMap((id) => available.filter((m) => m.id === id))
										.map((entry) =>
											modelEntry({
												...entry,
												name: entry.id,
												kind: kinds[entry.id],
											}),
										)
									await save(next)
									close()
								})
							}
						>
							{t('添加所选')}
						</Button>
					</div>
				</div>
			}
		>
			<div className={s.group}>
				<TextInput
					ref={input}
					type="search"
					aria-label={t('搜索模型')}
					placeholder={t('搜索模型 ID 或显示名称')}
					value={query}
					onChange={search}
				/>
				<ScrollArea className={s.fetchList}>
					{filtered.map((m) => {
						const exists = provider.models.some(
							(p) => p.name === m.id || p.id === m.id,
						)
						return (
							<div key={m.id} className={s.fetchRow}>
								<Checkbox
									className={s.fetchChoice}
									label={
										<span className={s.fieldLabelStack}>
											{m.id}
											{m.label && m.label !== m.id && (
												<span className={s.muted}>{m.label}</span>
											)}
										</span>
									}
									checked={ids.includes(m.id) || exists}
									disabled={exists}
									onChange={(enabled) =>
										choose(
											enabled
												? [...ids, m.id]
												: ids.filter((id) => id !== m.id),
										)
									}
								/>
								{exists ? (
									<span className={s.muted}>{t('已添加')}</span>
								) : (
									<SegmentedTabs
										ariaLabel={m.label || m.id}
										value={kinds[m.id] ?? modelKind(m.id)}
										items={[
											{ value: 'text', label: t('文本') },
											{ value: 'image', label: t('图片') },
										]}
										onChange={(kind) =>
											setKinds((prev) => ({ ...prev, [m.id]: kind }))
										}
									/>
								)}
							</div>
						)
					})}
					{!filtered.length && (
						<Banner>{t('没有可选模型，请更换关键词或手动添加。')}</Banner>
					)}
				</ScrollArea>
			</div>
		</Modal>
	)
}
function ModelEditor({
	provider,
	model,
	catalog,
	save,
	close,
}: {
	provider: MaskedModelProvider
	model?: ProviderModel
	catalog?: Catalog
	save: (m: ProviderModel) => Promise<void>
	close: () => void
}) {
	const [id] = useState(() => model?.id ?? crypto.randomUUID())
	const [draft, set] = useState<Partial<ProviderModel>>({})
	const { run, busy } = useOperation()
	const name = draft.name ?? model?.name ?? ''
	const missing = catalog?.(name)
	const suggestion = missing?.suggestion
	const sameModel =
		model &&
		(model.name === name.trim() ||
			catalog?.(model.name)?.suggestion === name.trim())
	const v = modelEntry({
		...(sameModel ? model : undefined),
		...draft,
		id,
		name,
		label: draft.label ?? model?.label,
	})
	const edit = (patch: Partial<ProviderModel>) => set({ ...draft, ...patch })
	const rename = (name: string) => {
		const {
			quality: _quality,
			nativeMaxEdge: _edge,
			resolution: _resolution,
			...rest
		} = draft
		set({ ...rest, name })
	}
	return (
		<Modal
			open
			size="wide"
			title={model ? t('编辑模型') : t('手动添加模型')}
			onClose={close}
			closeDisabled={busy}
			footer={
				<Button
					variant="primary"
					loading={busy}
					disabled={!v.name.trim()}
					onClick={() =>
						void run(async () => {
							await save({ ...v, name: v.name.trim() })
							close()
						})
					}
				>
					{t('确定')}
				</Button>
			}
		>
			<div className={s.stack}>
				<div className={s.pair}>
					<Field label={t('接口模型名')}>
						<TextInput value={v.name} onChange={rename} />
					</Field>
					<Field label={t('显示名称')}>
						<TextInput
							value={v.label ?? ''}
							onChange={(label) => edit({ label })}
						/>
					</Field>
				</div>
				{missing && (
					<Banner
						kind="warning"
						action={
							suggestion && (
								<Button size="sm" onClick={() => edit({ name: suggestion })}>
									{t('使用建议名称')}
								</Button>
							)
						}
					>
						<div role="status" className={s.grow}>
							{t('供应商返回的列表中没有此模型名。自定义模型仍可保存。')}
							{suggestion && (
								<div>{t('建议名称：{{name}}', { name: suggestion })}</div>
							)}
						</div>
					</Banner>
				)}
				<Row label={t('模型类型')}>
					<Choice
						label={t('模型类型')}
						value={v.kind}
						options={{ text: t('文本'), image: t('图片') }}
						onChange={(kind) => edit({ kind })}
					/>
				</Row>
				{v.kind === 'text' ? (
					<>
						<Switch
							label={t('识图')}
							on={!!v.vision}
							onChange={(vision) => edit({ vision })}
						/>
						<div className={s.pair}>
							<Field label={t('上下文长度')}>
								<NumberInput
									value={v.contextWindow ?? undefined}
									placeholder={capacity(defaultContext)}
									min={4096}
									onChange={(n) => edit({ contextWindow: n ?? null })}
								/>
							</Field>
							<Field label={t('最大输出')}>
								<NumberInput
									value={v.maxOutputTokens ?? undefined}
									placeholder={capacity(defaultOutput)}
									min={1}
									onChange={(n) => edit({ maxOutputTokens: n ?? null })}
								/>
							</Field>
						</div>
						<ThinkingLevels
							provider={provider}
							model={v}
							change={(thinkingLevels) => edit({ thinkingLevels })}
						/>
					</>
				) : (
					<ImageFields model={v} edit={edit} />
				)}
			</div>
		</Modal>
	)
}
const defaultContext = 262144
const defaultOutput = 65536
function capacity(n: number) {
	return n % 1024 === 0 ? n / 1024 + 'K' : formatTokenCount(n)
}
// 先添加的模型优先，只填空槽位。
function vacantAssignments(
	config: MaskedConfig,
	providerId: string,
	additions: ProviderModel[],
) {
	const pick = (fits: (m: ProviderModel) => boolean) => {
		const model = additions.find(fits)
		return model && { providerId, modelId: model.id }
	}
	const text = pick((m) => m.kind === 'text')
	const fits: Record<ModelSlot, ModelRef | undefined> = {
		fast: text,
		main: text,
		writing: text,
		visual: pick((m) => m.kind === 'text' && !!m.vision),
		image: pick((m) => m.kind === 'image'),
	}
	return Object.fromEntries(
		Object.entries(fits).filter(
			([slot, ref]) => ref && !config.assignments[slot as ModelSlot],
		),
	)
}
function ProviderDetails({
	config,
	onAssign,
	p,
	save,
	remove,
	fresh,
	onFetched,
	catalog,
	setCatalog,
}: {
	config: MaskedConfig
	catalog?: Catalog
	setCatalog: (catalog: Catalog | undefined) => void
	/** 刚添加的供应商：直接去拿它的模型列表。 */
	fresh: boolean
	onFetched: () => void
	onAssign: () => void
	p: MaskedModelProvider
	save: PreferencesProps['save']
	remove: () => void
}) {
	const [fetched, show] = useState<ModelList>()
	const [tested, mark] = useState(false)
	const test = useOperation()
	const [edit, select] = useState<ProviderModel | 'add'>()
	const [deleting, ask] = useState<ProviderModel>()
	const { run, busy } = useOperation()
	const toast = useToast()
	const provider = toUpdateProvider(p)
	async function update(next: ModelProvider) {
		await save({
			providers: toUpdateProviders(config.providers, {
				id: p.id,
				provider: next,
			}),
		})
	}
	async function enrich(models: ProviderModel[]) {
		const text = models.filter(
			(m) =>
				m.kind === 'text' &&
				(m.contextWindow == null ||
					m.maxOutputTokens == null ||
					m.thinkingLevels === undefined ||
					m.vision === undefined),
		)
		if (!text.length) return models
		const { results, failedSources } = await call('model.enrichModels', {
			providerId: p.id,
			models: text.map(({ id, name }) => ({ id, name })),
		})
		if (failedSources?.length) toast(t('部分信息源连接失败，请核对模型能力。'))
		const byId = new Map(results.map((item) => [item.id, item]))
		return models.map((model) => {
			const hit = byId.get(model.id)
			if (!hit) return model
			return {
				...model,
				contextWindow: model.contextWindow ?? hit.contextWindow,
				maxOutputTokens: model.maxOutputTokens ?? hit.maxOutputTokens,
				vision: model.vision ?? hit.vision,
				thinkingLevels: model.thinkingLevels ?? hit.thinkingLevels,
			}
		})
	}
	async function add(models: ProviderModel[]) {
		const additions = await enrich(models)
		await save({
			providers: toUpdateProviders(config.providers, {
				id: p.id,
				provider: { ...provider, models: [...provider.models, ...additions] },
			}),
			assignments: vacantAssignments(config, p.id, additions),
		})
	}
	async function fetchCatalog() {
		mark(false)
		setCatalog(undefined)
		const catalog = await call('model.fetchProviderModels', {
			providerId: p.id,
		}).catch((error) => {
			if (!commandError.check(error) || error.code !== 'auth') throw error
			// 列表权限与实际调用权限可能不同。
			toast(t('未能获取模型列表，可手动添加模型。'), CircleAlert)
		})
		if (!catalog) return
		const { models, baseUrl } = catalog
		if (baseUrl) await update({ ...provider, baseUrl })
		setCatalog(providerCatalog(models))
		return models
	}
	const openList = () => run(async () => show(await fetchCatalog()))
	const autoFetched = useRef(false)
	// biome-ignore lint/correctness/useExhaustiveDependencies: 只在刚添加时自动拿一次
	useEffect(() => {
		if (!fresh || autoFetched.current) return
		autoFetched.current = true
		onFetched()
		void openList()
	}, [fresh])
	return (
		<div className={s.formContent}>
			<section className={s.fields}>
				<header className={s.providerHeading}>
					<h3 className={s.heading}>{t('连接设置')}</h3>
					<IconButton icon={Trash2} label={t('删除供应商')} onClick={remove} />
				</header>
				<Connection
					provider={provider}
					busy={busy || test.busy}
					test={{
						passed: tested,
						loading: test.busy,
						run: () =>
							void test.run(async () => {
								if (await fetchCatalog()) mark(true)
							}),
					}}
					save={async (next) => {
						await update(next)
						if (
							next.baseUrl !== provider.baseUrl ||
							next.format !== provider.format ||
							next.apiKey !== provider.apiKey
						) {
							setCatalog(undefined)
							mark(false)
						}
					}}
				/>
			</section>
			<section className={s.fields}>
				<header className={s.providerHeading}>
					<h3 className={s.heading}>
						{t('模型列表')} <span className={s.muted}>{p.models.length}</span>
					</h3>
					<div className={s.listActions}>
						{p.models.some((m) => m.kind === 'text') && (
							<Button
								variant="ghost"
								loading={busy}
								onClick={() =>
									void run(async () =>
										update({
											...provider,
											models: await enrich(provider.models),
										}),
									)
								}
							>
								{t('补全信息')}
							</Button>
						)}
						<Button
							icon={Download}
							disabled={busy || test.busy}
							loading={busy}
							onClick={() => void openList()}
						>
							{t('从接口获取')}
						</Button>
						<Button icon={Plus} onClick={() => select('add')}>
							{t('手动添加模型')}
						</Button>
					</div>
				</header>
				{!p.models.length && (
					<div className={s.modelEmpty}>
						<strong>{t('还没有模型')}</strong>
						<p className={s.description}>
							{t('从接口选择模型，或填写接口模型名。')}
						</p>
					</div>
				)}
				{p.models.map((m) => {
					const assigned = assignedSlotsForModel(config, p.id, m.id)
					return (
						<div className={s.modelEntry} key={m.id}>
							<div className={s.modelMeta}>
								<div className={s.inline}>
									<strong className={s.settingName}>
										{modelDisplayName(m)}
									</strong>
									<StatusTag>
										{m.kind === 'text' ? t('文本') : t('图片')}
									</StatusTag>
									{m.kind === 'text' && m.vision && (
										<StatusTag>
											<Eye size={12} aria-hidden="true" />
											{t('识图')}
										</StatusTag>
									)}
									{catalog?.(m.name) && (
										<StatusWord tone="warning">{t('供应商未列出')}</StatusWord>
									)}
									{assigned.map((slot) => (
										<StatusTag key={slot}>{slots()[slot]}</StatusTag>
									))}
								</div>
								<div className={s.modelSpecs}>
									{m.label && m.label !== m.name && <span>{m.name}</span>}
									{m.kind === 'text' ? (
										<>
											<span>
												{t('上下文')}{' '}
												{capacity(m.contextWindow ?? defaultContext)}
											</span>
											<span>
												{t('最大输出')}{' '}
												{capacity(m.maxOutputTokens ?? defaultOutput)}
											</span>
										</>
									) : (
										<ImageSummary model={m} />
									)}
								</div>
							</div>
							<Test
								key={m.name + ':' + m.kind}
								model={m}
								reference={{ providerId: p.id, modelId: m.id }}
							/>
							<IconButton
								icon={Pencil}
								label={t('编辑模型')}
								onClick={() => select(m)}
							/>
							<IconButton
								icon={Trash2}
								label={t('删除模型')}
								onClick={() => ask(m)}
							/>
						</div>
					)
				})}
			</section>
			{p.models.some((m) => m.kind === 'text') &&
				!hasWorkingTextModel(config) && (
					<Banner
						action={
							<Button onClick={onAssign} icon={ArrowRight}>
								{t('前往角色模型')}
							</Button>
						}
					>
						{t('下一步：为制作组分配模型并保存。')}
					</Banner>
				)}
			{fetched && (
				<Fetch
					provider={p}
					available={fetched}
					save={add}
					close={() => show(undefined)}
				/>
			)}
			{edit && (
				<ModelEditor
					provider={p}
					catalog={catalog}
					model={edit === 'add' ? undefined : edit}
					close={() => select(undefined)}
					save={async (m) => {
						if (edit === 'add') await add([m])
						else {
							const [updated] = await enrich([m])
							await update({
								...provider,
								models: provider.models.map((old) =>
									old.id === m.id ? updated : old,
								),
							})
						}
					}}
				/>
			)}
			<ConfirmDialog
				danger
				open={!!deleting}
				title={t('删除模型')}
				message={deleting && modelDisplayName(deleting)}
				busy={busy}
				onCancel={() => ask(undefined)}
				onConfirm={() =>
					void run(async () => {
						await update({
							...provider,
							models: provider.models.filter((m) => m.id !== deleting?.id),
						})
						ask(undefined)
					})
				}
			/>
		</div>
	)
}
export function Models({
	config,
	save,
	tab,
	initialProvider,
	adding,
	firstSampleProvider,
	onAddingChange,
	onTabChange,
}: PreferencesProps & {
	tab: 'providers' | 'slots'
	initialProvider?: string
	adding: boolean
	firstSampleProvider: boolean
	onAddingChange: (open: boolean) => void
	onTabChange: (tab: 'slots' | 'providers') => void
}) {
	const [selected, select] = useState(() => {
		if (!initialProvider) return undefined
		if (config.providers.some((p) => p.id === initialProvider))
			return initialProvider
		const matches = config.providers.filter((p) => p.name === initialProvider)
		return matches.length === 1 ? matches[0]?.id : undefined
	})
	const providerTitle = useRef<HTMLElement>(null)
	useEffect(() => {
		if (initialProvider)
			providerTitle.current?.closest<HTMLElement>('[role="button"]')?.focus()
	}, [initialProvider])
	const [remove, ask] = useState(false)
	const [added, setAdded] = useState<string>()
	const [savingProvider, setSavingProvider] = useState(false)
	const [catalogs, setCatalogs] = useState(
		() => new Map<string, Catalog | undefined>(),
	)
	const { run, busy } = useOperation()
	const active =
		config.providers.find((p) => p.id === selected) ?? config.providers[0]
	const draftProvider: ModelProvider = {
		id: crypto.randomUUID(),
		name: '',
		format: 'openai-completions',
		compat: 'auto',
		baseUrl: '',
		apiKey: '',
		models: [],
	}
	return (
		<>
			{tab === 'slots' ? (
				<Pane key="models-slots" padding="default" testId="settings-content">
					<ReadingColumn width="form" className={s.formContent}>
						<h2 className={s.title}>{t('角色模型')}</h2>
						<Slots
							config={config}
							save={save}
							onProviders={() => onTabChange('providers')}
						/>
					</ReadingColumn>
				</Pane>
			) : active ? (
				<Pane scroll={false}>
					<ReadingColumn width="form" className={s.providers}>
						<ScrollArea testId="provider-list">
							<nav aria-label={t('供应商')}>
								{config.providers.map((p) => {
									const hasUrlIssue =
										!URL.canParse(p.baseUrl) ||
										!['http:', 'https:'].includes(new URL(p.baseUrl).protocol)
									return (
										<ListRow
											key={p.id}
											title={
												<span className={s.providerName}>
													<strong
														ref={active.id === p.id ? providerTitle : undefined}
														className={s.providerTitle}
														title={p.name}
													>
														{p.name}
													</strong>
													{(p.apiKeyLength === 0 || hasUrlIssue) && (
														<span
															className={s.warnIcon}
															title={t('需要检查密钥或地址')}
														>
															<KeyRound
																size={14}
																aria-label={t('需要检查密钥或地址')}
															/>
														</span>
													)}
													<span className={s.description}>
														{p.models.length}
													</span>
												</span>
											}
											subtitle={wireFormats[p.format]}
											selected={active.id === p.id}
											onClick={() => select(p.id)}
										/>
									)
								})}
							</nav>
						</ScrollArea>
						<ScrollArea key={active.id} testId="settings-content">
							<ProviderDetails
								config={config}
								p={active}
								catalog={catalogs.get(active.id)}
								setCatalog={(catalog) =>
									setCatalogs((prev) => new Map(prev).set(active.id, catalog))
								}
								fresh={added === active.id}
								onFetched={() => setAdded(undefined)}
								save={save}
								remove={() => ask(true)}
								onAssign={() => onTabChange('slots')}
							/>
						</ScrollArea>
					</ReadingColumn>
				</Pane>
			) : (
				<Pane key="models-empty" padding="none" testId="settings-content">
					<EmptyState
						placement="page"
						icon={Server}
						title={t('接入第一个供应商')}
						text={t('添加文字模型后，会自动分配给尚未配置的角色。')}
						actions={
							<Button
								variant="primary"
								icon={Plus}
								onClick={() => onAddingChange(true)}
							>
								{t('添加供应商')}
							</Button>
						}
					/>
				</Pane>
			)}
			{adding && (
				<Modal
					open
					title={t('添加供应商')}
					size="wide"
					closeDisabled={savingProvider}
					onClose={() => onAddingChange(false)}
				>
					<Connection
						provider={draftProvider}
						firstSampleProvider={firstSampleProvider}
						close={() => onAddingChange(false)}
						save={async (p) => {
							setSavingProvider(true)
							try {
								await save({
									providers: [...toUpdateProviders(config.providers), p],
									assignments: p.models.length
										? vacantAssignments(config, p.id, p.models)
										: undefined,
								})
								select(p.id)
								if (!p.models.length) setAdded(p.id)
							} finally {
								setSavingProvider(false)
							}
						}}
					/>
				</Modal>
			)}
			<ConfirmDialog
				danger
				open={remove}
				title={t('删除供应商')}
				message={active?.name}
				busy={busy}
				onCancel={() => ask(false)}
				onConfirm={() =>
					void run(async () => {
						if (!active) return
						await save({
							providers: toUpdateProviders(config.providers).filter(
								(p) => p.id !== active.id,
							),
						})
						ask(false)
					})
				}
			/>
		</>
	)
}
