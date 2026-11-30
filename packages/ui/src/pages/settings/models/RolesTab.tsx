import {
	type CommandOutput,
	type ConfigUpdate,
	type MaskedConfig,
	type ModelRef,
	type ModelSlot,
	roleModelDefaults,
	type TextSlot,
} from '@novelive/creator/contract'
import {
	AlertTriangle,
	Brain,
	Cable,
	Check,
	ChevronDown,
	CircleCheck,
	Eye,
	FilePenLine,
	Image,
	type LucideIcon,
	SlidersHorizontal,
	X,
	Zap,
} from 'lucide-react'
import { useEffect, useMemo, useRef, useState } from 'react'
import { Button, Spinner } from '../../../components/Button'
import { Collapse } from '../../../components/Collapse'
import { Banner } from '../../../components/Extended'
import { Details } from '../../../components/Feedback'
import {
	CompactSelect,
	Field,
	Select,
	TextInput,
} from '../../../components/Form'
import { InfoTooltip } from '../../../components/InfoTooltip'
import { useToast } from '../../../components/Toast'
import { formatErrorText, humanizeError } from '../../../format/errors'
import { msg, scoped } from '../../../i18n'
import { type ReadableError, readableError } from '../readable-error'
import { ImageResults } from '../SettingsPage'
import styles from './ModelSettings.module.css'
import {
	coreSlotLabels,
	findAssignedModel,
	modelDisplayName,
	textSlotOrder,
} from './presets'

const t = scoped('settings')

type ImageTests = CommandOutput<'model.testImage'>
type RoleTestState = {
	phase: 'testing' | 'done'
	result?: CommandOutput<'model.testText'> | ImageTests
	error?: ReadableError
}

const coreSlots: ReadonlyArray<{
	slot: ModelSlot
	label: string
	icon: LucideIcon
	kind: 'text' | 'image'
}> = [
	{ slot: 'fast', label: coreSlotLabels.fast, icon: Zap, kind: 'text' },
	{ slot: 'main', label: coreSlotLabels.main, icon: Brain, kind: 'text' },
	{
		slot: 'writing',
		label: coreSlotLabels.writing,
		icon: FilePenLine,
		kind: 'text',
	},
	{ slot: 'visual', label: coreSlotLabels.visual, icon: Eye, kind: 'text' },
	{ slot: 'image', label: coreSlotLabels.image, icon: Image, kind: 'image' },
]

const productionRoles = [
	['organizer', msg('整理')],
	['director', msg('主控')],
	['writer', msg('写手')],
	['reviewer-script', msg('审稿')],
	['artist', msg('美术导演')],
	['painter-portrait', msg('立绘画师')],
	['painter-scene', msg('场景画师')],
	['painter-variant', msg('差分画师')],
	['reviewer-visual', msg('视觉审核')],
	['illustration-screening', msg('EPUB 插图筛选')],
] as const

function encodeRef(ref: ModelRef | null | undefined): string {
	return ref ? `${ref.providerId}::${ref.modelId}` : ''
}

function decodeRef(value: string): ModelRef | null {
	if (!value) return null
	const sep = value.indexOf('::')
	if (sep <= 0) return null
	return { providerId: value.slice(0, sep), modelId: value.slice(sep + 2) }
}

function parseIntField(text: string, minimum: number) {
	const value = Number(text)
	if (!text.trim() || !Number.isSafeInteger(value) || value < minimum) {
		throw {
			code: 'invalid_config',
			localized: true,
			message: t('请输入不小于 {{minimum}} 的整数。', { minimum }),
		}
	}
	return value
}

function ImageParamsCard({
	image,
	update,
}: {
	image: MaskedConfig['models']['image']
	update(patch: ConfigUpdate): Promise<MaskedConfig>
}) {
	const toast = useToast()
	const [open, setOpen] = useState(false)
	const [saving, setSaving] = useState(false)
	const [draft, setDraft] = useState(() => ({
		concurrency: String(image.concurrency),
		retries: String(image.retries),
		postProcess: image.postProcess,
		upscaleTier: image.upscaleTier,
	}))

	useEffect(() => {
		setDraft({
			concurrency: String(image.concurrency),
			retries: String(image.retries),
			postProcess: image.postProcess,
			upscaleTier: image.upscaleTier,
		})
	}, [image])

	const dirty =
		draft.concurrency !== String(image.concurrency) ||
		draft.retries !== String(image.retries) ||
		draft.postProcess !== image.postProcess ||
		draft.upscaleTier !== image.upscaleTier

	async function save() {
		setSaving(true)
		try {
			await update({
				models: {
					image: {
						concurrency: parseIntField(draft.concurrency, 1),
						retries: parseIntField(draft.retries, 0),
						postProcess: draft.postProcess,
						upscaleTier: draft.upscaleTier,
					},
				},
			})
			toast(t('生图参数已保存'), Check)
		} catch (failure) {
			toast(formatErrorText(humanizeError(failure)), AlertTriangle)
		} finally {
			setSaving(false)
		}
	}

	const postProcessLabel = {
		off: t('关'),
		single: t('放大降噪'),
		double: t('双重放大降噪'),
	}[image.postProcess]
	return (
		<section
			className={`glass-panel ${styles.card}`}
			aria-label={t('生图参数')}
		>
			<button
				type="button"
				className={styles.paramHeader}
				aria-expanded={open}
				onClick={() => setOpen((value) => !value)}
			>
				<span className={styles.paramHeaderLeft}>
					<SlidersHorizontal size={17} strokeWidth={1.8} aria-hidden="true" />
					<strong>{t('生图参数')}</strong>
					<span className={styles.paramSummary}>
						{t('并发 {{concurrency}} · 重试 {{retries}} · {{postProcess}}', {
							concurrency: image.concurrency,
							retries: image.retries,
							postProcess: postProcessLabel,
						})}
					</span>
				</span>
				<span className="nl-chevron" data-open={open}>
					<ChevronDown size={16} strokeWidth={1.8} aria-hidden="true" />
				</span>
			</button>
			<Collapse open={open}>
				<div className={styles.paramBody}>
					<fieldset className={styles.formGrid} disabled={saving}>
						<Field label={t('同时出图数')}>
							<TextInput
								inputMode="numeric"
								value={draft.concurrency}
								onChange={(concurrency) =>
									setDraft((prev) => ({ ...prev, concurrency }))
								}
							/>
						</Field>
						<Field label={t('生图失败重试次数')}>
							<TextInput
								inputMode="numeric"
								value={draft.retries}
								onChange={(retries) =>
									setDraft((prev) => ({ ...prev, retries }))
								}
							/>
						</Field>
						<div className={styles.postProcessGrid}>
							<Field label={t('后处理')}>
								<Select
									aria-label={t('后处理')}
									value={draft.postProcess}
									options={[
										{ value: 'off', label: t('关') },
										{ value: 'single', label: t('放大降噪（默认）') },
										{ value: 'double', label: t('双重放大降噪') },
									]}
									onChange={(postProcess) =>
										setDraft((prev) => ({ ...prev, postProcess }))
									}
								/>
							</Field>
							<div className={styles.tooltipField}>
								<span
									className={`label-caps label-caps-zh ${styles.tooltipFieldLabel}`}
								>
									{t('放大档位')}
									{draft.upscaleTier !== 'anime' && (
										<InfoTooltip
											label={t('放大档位说明')}
											text={
												draft.upscaleTier === 'fast'
													? t('低性能机用，画质下降')
													: t('少改原画，保留纹理细节')
											}
										/>
									)}
								</span>
								<Select
									aria-label={t('放大档位')}
									value={draft.upscaleTier}
									disabled={draft.postProcess === 'off'}
									options={[
										{ value: 'anime', label: t('动漫（默认）') },
										{ value: 'fast', label: t('快速') },
										{ value: 'detail', label: t('保留细节') },
									]}
									onChange={(upscaleTier) =>
										setDraft((prev) => ({ ...prev, upscaleTier }))
									}
								/>
							</div>
						</div>
					</fieldset>
					{dirty && (
						<div className={styles.formActions}>
							<Button
								size="sm"
								variant="ghost"
								disabled={saving}
								onClick={() =>
									setDraft({
										concurrency: String(image.concurrency),
										retries: String(image.retries),
										postProcess: image.postProcess,
										upscaleTier: image.upscaleTier,
									})
								}
							>
								{t('还原')}
							</Button>
							<Button
								size="sm"
								variant="primary"
								loading={saving}
								onClick={() => void save()}
							>
								{t('保存')}
							</Button>
						</div>
					)}
				</div>
			</Collapse>
		</section>
	)
}

export function RolesTab({
	config,
	update,
	onGoProviders,
}: {
	config: MaskedConfig
	update(patch: ConfigUpdate): Promise<MaskedConfig>
	onGoProviders(): void
}) {
	const toast = useToast()
	const [busy, setBusy] = useState(false)
	const [subRolesOpen, setSubRolesOpen] = useState(false)
	const [tests, setTests] = useState<Partial<Record<ModelSlot, RoleTestState>>>(
		{},
	)
	const activeTests = useRef<Map<ModelSlot, AbortController>>(new Map())

	useEffect(() => {
		const map = activeTests.current
		return () => {
			for (const controller of map.values()) controller.abort()
			map.clear()
		}
	}, [])

	const textOptions = useMemo(() => {
		const list: { value: string; label: string; group?: string }[] = [
			{ value: '', label: t('未分配') },
		]
		for (const provider of config.providers) {
			for (const model of provider.models) {
				if (model.kind !== 'text') continue
				list.push({
					value: encodeRef({ providerId: provider.id, modelId: model.id }),
					label: modelDisplayName(model),
					group: provider.name,
				})
			}
		}
		return list
	}, [config.providers])

	const visualOptions = useMemo(() => {
		const list: { value: string; label: string; group?: string }[] = [
			{ value: '', label: t('未分配') },
		]
		for (const provider of config.providers) {
			const sorted = provider.models
				.filter((model) => model.kind === 'text')
				.sort((a, b) => Number(Boolean(b.vision)) - Number(Boolean(a.vision)))
			for (const model of sorted) {
				const base = modelDisplayName(model)
				list.push({
					value: encodeRef({ providerId: provider.id, modelId: model.id }),
					label: model.vision ? `${base} · ${t('识图')}` : base,
					group: provider.name,
				})
			}
		}
		return list
	}, [config.providers])

	const imageOptions = useMemo(() => {
		const list: { value: string; label: string; group?: string }[] = [
			{ value: '', label: t('未分配') },
		]
		for (const provider of config.providers) {
			for (const model of provider.models) {
				if (model.kind !== 'image') continue
				list.push({
					value: encodeRef({ providerId: provider.id, modelId: model.id }),
					label: modelDisplayName(model),
					group: provider.name,
				})
			}
		}
		return list
	}, [config.providers])

	const hasAnyModel = textOptions.length > 1 || imageOptions.length > 1

	async function assign(slot: ModelSlot, encoded: string) {
		setBusy(true)
		try {
			await update({ assignments: { [slot]: decodeRef(encoded) } })
			setTests((prev) => {
				const next = { ...prev }
				delete next[slot]
				return next
			})
			toast(t('角色模型已更新'), Check)
		} catch (failure) {
			toast(formatErrorText(humanizeError(failure)), AlertTriangle)
		} finally {
			setBusy(false)
		}
	}

	async function testSlot(slot: ModelSlot) {
		const running = activeTests.current.get(slot)
		if (running) {
			running.abort()
			return
		}
		const controller = new AbortController()
		activeTests.current.set(slot, controller)
		setTests((prev) => ({ ...prev, [slot]: { phase: 'testing' } }))
		try {
			const call =
				slot === 'image'
					? window.novelive.call('model.testImage', {})
					: window.novelive.call('model.testText', { slot })
			controller.signal.addEventListener('abort', call.cancel, { once: true })
			const result = await call.promise
			setTests((prev) => ({ ...prev, [slot]: { phase: 'done', result } }))
		} catch (failure) {
			setTests((prev) => ({
				...prev,
				[slot]: {
					phase: 'done',
					error: readableError(
						controller.signal.aborted ? { code: 'cancelled' } : failure,
					),
				},
			}))
		} finally {
			activeTests.current.delete(slot)
		}
	}

	function slotBoundName(slot: TextSlot): string {
		const assigned = findAssignedModel(config, slot)
		if (assigned) return modelDisplayName(assigned.model)
		return config.models[slot].model.trim()
	}

	return (
		<div className={styles.panel}>
			{!hasAnyModel && (
				<Banner
					kind="info"
					action={
						<Button size="sm" variant="primary" onClick={onGoProviders}>
							{t('前往配置供应商')}
						</Button>
					}
				>
					{t('先在「供应商」中添加供应商和模型，即可在这里为各角色直接选择。')}
				</Banner>
			)}

			<section aria-labelledby="core-model-roles">
				<h2
					id="core-model-roles"
					className={`label-caps label-caps-zh ${styles.sectionLabel}`}
				>
					{t('核心角色')}
				</h2>
				<div className={`glass-panel ${styles.card}`}>
					{coreSlots.map(({ slot, label, icon: Icon, kind }) => {
						const assigned = findAssignedModel(config, slot)
						const legacyModel = !assigned
							? config.models[slot].model.trim()
							: ''
						const options =
							kind === 'image'
								? imageOptions
								: slot === 'visual'
									? visualOptions
									: textOptions
						const test = tests[slot]
						const testing = test?.phase === 'testing'
						const images =
							test?.result && 'generate' in test.result
								? test.result
								: undefined
						const testOk =
							test?.phase === 'done' &&
							!test.error &&
							test.result &&
							(!images || Object.values(images).every((item) => item.ok))
						const canTest = Boolean(assigned || legacyModel)

						return (
							<div key={slot} className={styles.roleRow}>
								<div className={styles.roleMain}>
									<span className={styles.modelIcon}>
										<Icon size={19} strokeWidth={1.8} aria-hidden="true" />
									</span>
									<div className={styles.roleMeta}>
										<span className={styles.roleTitle}>{t(label)}</span>
										<span className={styles.roleSub}>
											{assigned
												? `${assigned.provider.name} · ${assigned.model.name}`
												: legacyModel
													? t('旧配置 · {{model}}', { model: legacyModel })
													: t('未分配')}
										</span>
									</div>
									<div className={styles.roleControls}>
										<CompactSelect
											aria-label={t(label)}
											className={styles.roleSelect}
											value={encodeRef(config.assignments[slot])}
											options={options}
											disabled={busy || options.length <= 1}
											onChange={(value) => void assign(slot, value)}
										/>
										<Button
											size="sm"
											variant="ghost"
											icon={testing ? X : Cable}
											disabled={!canTest && !testing}
											onClick={() => void testSlot(slot)}
										>
											{testing ? (
												<>
													<Spinner size={13} />
													{t('取消')}
												</>
											) : (
												t('测试')
											)}
										</Button>
									</div>
								</div>
								{test?.phase === 'done' && (
									<div className={styles.inlineFeedback}>
										{test.error ? (
											<span
												role="status"
												className={`${styles.inlineStatus} ${styles.statusError}`}
												data-error-code={test.error.code}
											>
												<AlertTriangle
													size={14}
													strokeWidth={1.8}
													aria-hidden="true"
												/>
												{test.error.message}
												{test.error.detail && (
													<Details>
														<pre className={styles.errorDetail}>
															{test.error.detail}
														</pre>
													</Details>
												)}
											</span>
										) : testOk ? (
											<span
												role="status"
												className={`${styles.inlineStatus} ${styles.statusSuccess}`}
											>
												<CircleCheck
													size={14}
													strokeWidth={1.8}
													aria-hidden="true"
												/>
												{t('连接成功')}
											</span>
										) : null}
										{images && <ImageResults results={images} />}
									</div>
								)}
							</div>
						)
					})}
				</div>
			</section>

			<ImageParamsCard image={config.models.image} update={update} />

			<section aria-labelledby="granular-role-models">
				<button
					type="button"
					className={styles.collapseToggle}
					aria-expanded={subRolesOpen}
					aria-controls="granular-role-models-panel"
					onClick={() => setSubRolesOpen((value) => !value)}
				>
					<span id="granular-role-models" className="label-caps label-caps-zh">
						{t('细分生产角色')}
					</span>
					<span className="nl-chevron" data-open={subRolesOpen}>
						<ChevronDown size={15} strokeWidth={1.8} aria-hidden="true" />
					</span>
				</button>
				<Collapse open={subRolesOpen}>
					<section
						id="granular-role-models-panel"
						className={`glass-panel ${styles.card}`}
						aria-label={t('角色模型配置')}
					>
						{productionRoles.map(([role, name]) => {
							const currentSlot =
								config.production.roleModels[role] ?? roleModelDefaults[role]
							return (
								<div className={styles.subRoleRow} key={role}>
									<strong>{t(name)}</strong>
									<CompactSelect
										aria-label={t('{{name}}模型', { name: t(name) })}
										className={styles.subRoleSelect}
										value={currentSlot}
										options={textSlotOrder.map((slot) => {
											const title = t(coreSlotLabels[slot])
											const bound = slotBoundName(slot)
											const base =
												slot === roleModelDefaults[role]
													? t('{{title}}（默认）', { title })
													: title
											return {
												value: slot,
												label: bound ? `${base} · ${bound}` : base,
											}
										})}
										disabled={busy}
										onChange={(slot) => {
											setBusy(true)
											void update({
												production: { roleModels: { [role]: slot } },
											})
												.then(
													() => toast(t('角色模型已更新'), Check),
													(failure) =>
														toast(
															formatErrorText(humanizeError(failure)),
															AlertTriangle,
														),
												)
												.finally(() => setBusy(false))
										}}
									/>
								</div>
							)
						})}
					</section>
				</Collapse>
			</section>
		</div>
	)
}
