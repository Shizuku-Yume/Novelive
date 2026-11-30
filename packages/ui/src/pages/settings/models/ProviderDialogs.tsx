import type {
	MaskedConfig,
	MaskedModelProvider,
	ModelProvider,
	ProviderModel,
} from '@novelive/creator/contract'
import {
	CheckSquare,
	Image,
	MessageSquareText,
	Plus,
	Square,
} from 'lucide-react'
import { useEffect, useMemo, useRef, useState } from 'react'
import { Button } from '../../../components/Button'
import { Checkbox } from '../../../components/Extended'
import { ErrorNotice, LoadingState } from '../../../components/Feedback'
import { Field, Select, TextInput } from '../../../components/Form'
import { InfoTooltip } from '../../../components/InfoTooltip'
import { Modal } from '../../../components/Modal'
import { ScrollArea } from '../../../components/ScrollArea'
import { scoped } from '../../../i18n'
import { ApiKeyInput, formatOptions } from '../ModelFields'
import { type ReadableError, readableError } from '../readable-error'
import styles from './ModelSettings.module.css'
import {
	defaultImageMaxEdge,
	defaultImageQuality,
	resolveCatalogCapabilities,
} from './presets'

const t = scoped('settings')

function parseOptionalInt(text: string, minimum: number): number | null {
	const trimmed = text.trim()
	if (!trimmed) return null
	const value = Number(trimmed)
	if (!Number.isSafeInteger(value) || value < minimum) {
		throw {
			code: 'invalid_config',
			localized: true,
			message: t('请输入不小于 {{minimum}} 的整数。', { minimum }),
		}
	}
	return value
}

export function AddProviderModal({
	open,
	busy,
	onClose,
	onSubmit,
}: {
	open: boolean
	busy: boolean
	onClose(): void
	onSubmit(provider: ModelProvider): Promise<void>
}) {
	const [name, setName] = useState('')
	const [format, setFormat] =
		useState<ModelProvider['format']>('openai-completions')
	const [baseUrl, setBaseUrl] = useState('')
	const [apiKey, setApiKey] = useState('')
	const [error, setError] = useState<ReadableError>()

	useEffect(() => {
		if (!open) return
		setName('')
		setFormat('openai-completions')
		setBaseUrl('')
		setApiKey('')
		setError(undefined)
	}, [open])

	async function submit() {
		const trimmedName = name.trim()
		if (!trimmedName) {
			setError({ code: 'invalid_config', message: t('请填写供应商名称。') })
			return
		}
		setError(undefined)
		try {
			await onSubmit({
				id: crypto.randomUUID(),
				name: trimmedName,
				compat: 'auto',
				format,
				baseUrl: baseUrl.trim(),
				apiKey,
				models: [],
			})
		} catch (failure) {
			setError(readableError(failure))
		}
	}

	return (
		<Modal
			open={open}
			title={t('添加供应商')}
			width={500}
			closeDisabled={busy}
			onClose={onClose}
			footer={
				<>
					<Button variant="ghost" disabled={busy} onClick={onClose}>
						{t('取消')}
					</Button>
					<Button
						variant="primary"
						icon={Plus}
						loading={busy}
						onClick={() => void submit()}
					>
						{t('添加供应商')}
					</Button>
				</>
			}
		>
			<div className={styles.modalForm}>
				<fieldset className={styles.formGrid} disabled={busy}>
					<Field label={t('供应商名称')}>
						<TextInput
							value={name}
							placeholder={t('例如中转站或官方服务名')}
							onChange={setName}
						/>
					</Field>
					<Field label={t('接入点格式')}>
						<Select
							aria-label={t('接入点格式')}
							value={format}
							options={formatOptions.map(([value, label]) => ({
								value,
								label: t(label),
							}))}
							onChange={setFormat}
						/>
					</Field>
					<div className={styles.fullSpan}>
						<Field label={t('接口地址')}>
							<TextInput
								value={baseUrl}
								placeholder="https://…/v1"
								onChange={setBaseUrl}
							/>
						</Field>
					</div>
					<div className={styles.fullSpan}>
						<ApiKeyInput value={apiKey} onChange={setApiKey} />
					</div>
				</fieldset>
				{error && <ErrorNotice message={error.message} detail={error.detail} />}
			</div>
		</Modal>
	)
}

type ImageQuality = MaskedConfig['models']['image']['quality']
type ImageMaxEdge = MaskedConfig['models']['image']['nativeMaxEdge']
type ImageFamily = NonNullable<MaskedConfig['models']['image']['family']>

export function EditModelModal({
	open,
	provider,
	editing,
	defaultQuality = defaultImageQuality,
	defaultNativeMaxEdge = defaultImageMaxEdge,
	busy,
	onClose,
	onSubmit,
}: {
	open: boolean
	provider: MaskedModelProvider
	editing?: ProviderModel
	defaultQuality?: ImageQuality
	defaultNativeMaxEdge?: ImageMaxEdge
	busy: boolean
	onClose(): void
	onSubmit(model: ProviderModel): Promise<void>
}) {
	const [kind, setKind] = useState<'text' | 'image'>('text')
	const [name, setName] = useState('')
	const [label, setLabel] = useState('')
	const [vision, setVision] = useState(false)
	const [contextWindow, setContextWindow] = useState('')
	const [maxOutputTokens, setMaxOutputTokens] = useState('')
	const [quality, setQuality] = useState<ImageQuality>(defaultQuality)
	const [nativeMaxEdge, setNativeMaxEdge] =
		useState<ImageMaxEdge>(defaultNativeMaxEdge)
	const [family, setFamily] = useState<ImageFamily>('openai')
	const [error, setError] = useState<ReadableError>()
	const suggestRevision = useRef(0)

	useEffect(() => {
		if (!open) return
		suggestRevision.current++
		setKind(editing?.kind ?? 'text')
		setName(editing?.name ?? '')
		setLabel(editing?.label ?? '')
		setVision(Boolean(editing?.vision))
		setContextWindow(editing?.contextWindow?.toString() ?? '')
		setMaxOutputTokens(editing?.maxOutputTokens?.toString() ?? '')
		setQuality(editing?.quality ?? defaultQuality)
		setNativeMaxEdge(editing?.nativeMaxEdge ?? defaultNativeMaxEdge)
		setFamily(
			editing?.kind === 'image' ? (editing.family ?? 'openai') : 'openai',
		)
		setError(undefined)
	}, [open, editing, defaultQuality, defaultNativeMaxEdge])
	async function suggestCapabilities(modelName: string) {
		const trimmed = modelName.trim()
		if (!trimmed || kind !== 'text') return
		const current = ++suggestRevision.current
		const value = await window.novelive.call(
			'model.suggestCatalogCapabilities',
			{
				model: trimmed,
				format: provider.format,
				compat: 'auto',
			},
		).promise
		if (value !== null && current === suggestRevision.current) {
			if (value.contextWindow !== null) {
				setContextWindow((existing) =>
					existing.trim() ? existing : String(value.contextWindow),
				)
			}
			// Vision is an explicit catalog capability: prefill the checkbox
			// only for models the catalog declares vision-capable (spec §2 —
			// no model-name guessing).
			if (!editing && value.vision === true) {
				setVision(true)
			}
		}
	}

	async function submit() {
		const trimmedName = name.trim()
		if (!trimmedName) {
			setError({ code: 'invalid_config', message: t('请填写模型 ID。') })
			return
		}
		setError(undefined)
		try {
			const parsedContext = parseOptionalInt(contextWindow, 4096)
			const catalog =
				kind === 'text'
					? await resolveCatalogCapabilities(trimmedName, provider.format)
					: null
			if (
				kind === 'text' &&
				parsedContext === null &&
				catalog !== null &&
				catalog.contextWindow === null
			) {
				setError({
					code: 'invalid_config',
					message: t('无法确定该模型的上下文长度，请手动填写。'),
				})
				return
			}
			const resolvedContext =
				kind === 'text'
					? (parsedContext ?? catalog?.contextWindow ?? null)
					: null
			const next: ProviderModel =
				kind === 'image'
					? {
							id: editing?.id ?? crypto.randomUUID(),
							name: trimmedName,
							...(label.trim() ? { label: label.trim() } : {}),
							kind: 'image',
							quality,
							nativeMaxEdge,
							family,
						}
					: {
							id: editing?.id ?? crypto.randomUUID(),
							name: trimmedName,
							...(label.trim() ? { label: label.trim() } : {}),
							kind: 'text',
							...(vision || catalog?.vision === true ? { vision: true } : {}),
							contextWindow: resolvedContext,
							maxOutputTokens: parseOptionalInt(maxOutputTokens, 1),
						}
			await onSubmit(next)
		} catch (failure) {
			setError(readableError(failure))
		}
	}

	return (
		<Modal
			open={open}
			title={editing ? t('编辑模型') : t('添加模型')}
			width={480}
			closeDisabled={busy}
			onClose={onClose}
			footer={
				<>
					<Button variant="ghost" disabled={busy} onClick={onClose}>
						{t('取消')}
					</Button>
					<Button
						variant="primary"
						loading={busy}
						onClick={() => void submit()}
					>
						{editing ? t('保存') : t('添加')}
					</Button>
				</>
			}
		>
			<div className={styles.modalForm}>
				<div className={styles.segment}>
					<button
						type="button"
						aria-pressed={kind === 'text'}
						className={styles.segmentBtn}
						data-active={kind === 'text' || undefined}
						disabled={busy}
						onClick={() => setKind('text')}
					>
						<MessageSquareText size={14} strokeWidth={1.8} aria-hidden="true" />
						{t('文本模型')}
					</button>
					<button
						type="button"
						aria-pressed={kind === 'image'}
						className={styles.segmentBtn}
						data-active={kind === 'image' || undefined}
						disabled={busy}
						onClick={() => setKind('image')}
					>
						<Image size={14} strokeWidth={1.8} aria-hidden="true" />
						{t('图片模型')}
					</button>
				</div>
				<fieldset className={styles.formGrid} disabled={busy}>
					<div className={styles.fullSpan}>
						<Field label={t('模型 ID')}>
							<TextInput
								value={name}
								placeholder={
									kind === 'image'
										? 'gpt-image-2.6-sunburst'
										: 'devin-swe-2-1 / deepseek-v4.1-flash'
								}
								onChange={(value) => {
									suggestRevision.current++
									setName(value)
								}}
								onBlur={() => {
									suggestCapabilities(name).catch((failure: unknown) => {
										setError(readableError(failure))
									})
								}}
							/>
						</Field>
					</div>
					<div className={styles.fullSpan}>
						<Field label={t('显示名称')}>
							<TextInput
								value={label}
								placeholder={t('留空则直接显示模型 ID')}
								onChange={setLabel}
							/>
						</Field>
					</div>
					{kind === 'text' ? (
						<>
							<Field label={t('上下文长度')}>
								<TextInput
									inputMode="numeric"
									value={contextWindow}
									placeholder={t('留空时按接口或目录自动识别')}
									onChange={(value) => {
										suggestRevision.current++
										setContextWindow(value)
									}}
								/>
							</Field>
							<Field label={t('最大输出 Token')}>
								<TextInput
									inputMode="numeric"
									value={maxOutputTokens}
									placeholder={t('留空自动（如 65536）')}
									onChange={setMaxOutputTokens}
								/>
							</Field>
							<div className={`${styles.fullSpan} ${styles.checkboxRow}`}>
								<Checkbox
									checked={vision}
									onChange={setVision}
									label={t('支持识图（视觉审核与插图筛选）')}
								/>
							</div>
						</>
					) : (
						<>
							<Field label={t('生图质量')}>
								<Select
									aria-label={t('生图质量')}
									value={quality}
									options={[
										{ value: 'high', label: t('高') },
										{ value: 'medium', label: t('中') },
										{ value: 'low', label: t('低') },
									]}
									onChange={setQuality}
								/>
							</Field>
							<div className={styles.tooltipField}>
								<span
									className={`label-caps label-caps-zh ${styles.tooltipFieldLabel}`}
								>
									{t('原生长边上限')}
									<InfoTooltip
										label={t('原生长边上限说明')}
										text={t('超出部分由本地放大')}
									/>
								</span>
								<Select
									aria-label={t('原生长边上限')}
									value={String(nativeMaxEdge)}
									options={[
										{ value: '1536', label: t('1536 · Codex 渠道') },
										{ value: '2048', label: '2048' },
										{ value: '2560', label: t('2560 · OpenAI 官方 API') },
										{ value: '2816', label: '2816' },
										{
											value: '3840',
											label: t('3840 · 4K（实验性）'),
										},
									]}
									onChange={(value) =>
										setNativeMaxEdge(Number(value) as ImageMaxEdge)
									}
								/>
							</div>
							<div className={styles.tooltipField}>
								<span
									className={`label-caps label-caps-zh ${styles.tooltipFieldLabel}`}
								>
									{t('接口协议')}
									<InfoTooltip
										label={t('接口协议说明')}
										text={t(
											'接口使用 OpenAI 图片协议还是 seedream 协议，按供应商文档选择。',
										)}
									/>
								</span>
								<Select
									aria-label={t('接口协议')}
									value={family}
									options={[
										{ value: 'openai', label: 'OpenAI images' },
										{ value: 'seedream', label: 'seedream' },
									]}
									onChange={(value) => setFamily(value as ImageFamily)}
								/>
							</div>
						</>
					)}
				</fieldset>
				{error && <ErrorNotice message={error.message} detail={error.detail} />}
			</div>
		</Modal>
	)
}

export function FetchModelsModal({
	open,
	provider,
	busy,
	onClose,
	onAdd,
}: {
	open: boolean
	provider: MaskedModelProvider
	busy: boolean
	onClose(): void
	onAdd(models: ProviderModel[]): Promise<void>
}) {
	const [loading, setLoading] = useState(false)
	const [adding, setAdding] = useState(false)
	const [error, setError] = useState<ReadableError>()
	const [remote, setRemote] = useState<{ id: string; label?: string }[]>([])
	const [query, setQuery] = useState('')
	const [selected, setSelected] = useState<Set<string>>(new Set())
	const [kinds, setKinds] = useState<Record<string, 'text' | 'image'>>({})

	const existingNames = useMemo(
		() => new Set(provider.models.map((item) => item.name)),
		[provider.models],
	)

	useEffect(() => {
		if (!open) return
		setQuery('')
		setSelected(new Set())
		setKinds({})
		setError(undefined)
		setRemote([])
		setLoading(true)
		const call = window.novelive.call('model.fetchProviderModels', {
			providerId: provider.id,
		})
		void call.promise
			.then((result) => {
				setRemote(result.models)
			})
			.catch((failure) => {
				setError(readableError(failure))
			})
			.finally(() => setLoading(false))
		return () => call.cancel()
	}, [open, provider.id])

	const filtered = useMemo(() => {
		const keyword = query.trim().toLowerCase()
		if (!keyword) return remote
		return remote.filter(
			(item) =>
				item.id.toLowerCase().includes(keyword) ||
				item.label?.toLowerCase().includes(keyword),
		)
	}, [remote, query])

	function toggle(id: string) {
		setSelected((prev) => {
			const next = new Set(prev)
			if (next.has(id)) next.delete(id)
			else next.add(id)
			return next
		})
	}

	async function confirmAdd() {
		const chosen = remote.filter((item) => selected.has(item.id))
		if (!chosen.length) return
		setAdding(true)
		setError(undefined)
		try {
			const created: ProviderModel[] = await Promise.all(
				chosen.map(async (item) => {
					const kind = kinds[item.id] ?? 'text'
					if (kind === 'image') {
						return {
							id: crypto.randomUUID(),
							name: item.id,
							...(item.label ? { label: item.label } : {}),
							kind: 'image' as const,
							quality: defaultImageQuality,
							nativeMaxEdge: defaultImageMaxEdge,
						}
					}
					const catalog = await resolveCatalogCapabilities(
						item.id,
						provider.format,
					)
					return {
						id: crypto.randomUUID(),
						name: item.id,
						...(item.label ? { label: item.label } : {}),
						kind: 'text' as const,
						...(catalog.vision ? { vision: true } : {}),
						...(catalog.contextWindow !== null
							? { contextWindow: catalog.contextWindow }
							: {}),
					}
				}),
			)
			const unmatched = created.filter(
				(model) => model.kind === 'text' && model.contextWindow === undefined,
			)
			await onAdd(created)
			if (unmatched.length) {
				setError({
					code: 'invalid_config',
					message: t(
						'以下模型未匹配到上下文长度，添加后请在编辑中填写：{{models}}',
						{
							models: unmatched.map((model) => model.name).join(t('、')),
						},
					),
				})
			}
		} catch (failure) {
			setError(readableError(failure))
		} finally {
			setAdding(false)
		}
	}

	const working = busy || adding

	return (
		<Modal
			open={open}
			title={t('从供应商获取模型')}
			width={540}
			closeDisabled={working}
			onClose={onClose}
			footer={
				<>
					{selected.size > 0 && (
						<span className={styles.modalFooterCount}>
							{t('已选 {{count}} 个', { count: selected.size })}
						</span>
					)}
					<Button variant="ghost" disabled={working} onClick={onClose}>
						{t('取消')}
					</Button>
					<Button
						variant="primary"
						disabled={working || selected.size === 0}
						loading={working}
						onClick={() => void confirmAdd()}
					>
						{t('添加所选')}
					</Button>
				</>
			}
		>
			<div className={styles.modalForm}>
				{loading ? (
					<LoadingState text={t('正在获取模型列表…')} />
				) : error ? (
					<ErrorNotice message={error.message} detail={error.detail} />
				) : (
					<>
						<div className={styles.fetchSearch}>
							<TextInput
								value={query}
								placeholder={t('搜索模型 ID…')}
								onChange={setQuery}
							/>
						</div>
						<ScrollArea className={styles.fetchList}>
							<div className={styles.fetchItems}>
								{filtered.length === 0 ? (
									<div className={styles.fetchEmpty}>
										{remote.length === 0
											? t('接口未返回可用模型')
											: t('没有匹配的模型')}
									</div>
								) : (
									filtered.map((item) => {
										const added = existingNames.has(item.id)
										const checked = added || selected.has(item.id)
										const kind = kinds[item.id] ?? 'text'
										return (
											<div key={item.id} className={styles.fetchRowWrap}>
												<button
													type="button"
													disabled={added}
													aria-pressed={checked}
													className={`hover-row ${styles.fetchRow}`}
													data-disabled={added || undefined}
													onClick={() => toggle(item.id)}
												>
													{checked ? (
														<CheckSquare
															size={16}
															strokeWidth={1.8}
															aria-hidden="true"
														/>
													) : (
														<Square
															size={16}
															strokeWidth={1.8}
															aria-hidden="true"
														/>
													)}
													<div className={styles.fetchRowInfo}>
														<span className={styles.fetchRowId}>{item.id}</span>
														{item.label && (
															<span className={styles.fetchRowLabel}>
																{item.label}
															</span>
														)}
													</div>
												</button>
												<span className={styles.fetchRowMeta}>
													<Select
														aria-label={t('模型类型')}
														value={kind}
														disabled={added}
														options={[
															{ value: 'text', label: t('文本') },
															{ value: 'image', label: t('图片') },
														]}
														onChange={(value) =>
															setKinds((prev) => ({
																...prev,
																[item.id]: value as 'text' | 'image',
															}))
														}
													/>
												</span>
												{added && (
													<span className={styles.fetchRowAdded}>
														{t('已添加')}
													</span>
												)}
											</div>
										)
									})
								)}
							</div>
						</ScrollArea>
					</>
				)}
			</div>
		</Modal>
	)
}
