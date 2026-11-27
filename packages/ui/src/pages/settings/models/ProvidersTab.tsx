import type {
	CommandOutput,
	ConfigUpdate,
	MaskedConfig,
	MaskedModelProvider,
	ModelProvider,
	ProviderModel,
} from '@novelive/creator/contract'
import {
	AlertTriangle,
	Cable,
	Check,
	CircleCheck,
	Database,
	Download,
	Eye,
	Image,
	KeyRound,
	PenLine,
	Plus,
	Server,
	Sparkles,
	Trash2,
	X,
} from 'lucide-react'
import { useEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { Button, IconButton, Spinner } from '../../../components/Button'
import {
	Banner,
	Chip,
	ConfirmDialog,
	Tooltip,
} from '../../../components/Extended'
import { Details } from '../../../components/Feedback'
import { Field, Select, TextInput } from '../../../components/Form'
import { useToast } from '../../../components/Toast'
import { scoped } from '../../../i18n'
import { ApiKeyInput, formatLabel, formatOptions } from '../ModelFields'
import {
	ImageResults,
	type ReadableError,
	readableError,
} from '../SettingsPage'
import styles from './ModelSettings.module.css'
import {
	AddProviderModal,
	EditModelModal,
	FetchModelsModal,
} from './ProviderDialogs'
import {
	assignedSlotsForModel,
	coreSlotLabels,
	defaultContextWindow,
	formatTokenCount,
	hasLegacyModels,
	modelDisplayName,
	toUpdateProvider,
	toUpdateProviders,
} from './presets'

const t = scoped('settings')

type ImageTests = CommandOutput<'model.testImage'>
type ModelTestState = {
	phase: 'testing' | 'done'
	result?: CommandOutput<'model.testText'> | ImageTests
	error?: ReadableError
}

function providerDraft(provider: MaskedModelProvider) {
	return {
		name: provider.name,
		format: provider.format,
		baseUrl: provider.baseUrl,
		apiKey: provider.apiKeyMasked as string,
	}
}

export function ProvidersTab({
	config,
	addSignal,
	update,
	migrateLegacy,
}: {
	config: MaskedConfig
	addSignal: number
	update(patch: ConfigUpdate): Promise<MaskedConfig>
	migrateLegacy(): Promise<MaskedConfig>
}) {
	const toast = useToast()
	const { i18n } = useTranslation()
	const [selectedId, setSelectedId] = useState<string>(
		() => config.providers[0]?.id ?? '',
	)
	const [addOpen, setAddOpen] = useState(false)
	const [modelModal, setModelModal] = useState<{
		open: boolean
		editing?: ProviderModel
	}>({ open: false })
	const [fetchOpen, setFetchOpen] = useState(false)
	const [deletingProvider, setDeletingProvider] =
		useState<MaskedModelProvider>()
	const [deletingModel, setDeletingModel] = useState<ProviderModel>()
	const [saving, setSaving] = useState(false)
	const [enriching, setEnriching] = useState(false)
	const [migrating, setMigrating] = useState(false)
	const [tests, setTests] = useState<Record<string, ModelTestState>>({})
	const activeTests = useRef<Map<string, AbortController>>(new Map())
	const lastAddSignal = useRef(addSignal)
	useEffect(() => {
		const map = activeTests.current
		return () => {
			for (const controller of map.values()) controller.abort()
			map.clear()
		}
	}, [])

	useEffect(() => {
		if (addSignal !== lastAddSignal.current) {
			lastAddSignal.current = addSignal
			setAddOpen(true)
		}
	}, [addSignal])

	const activeProvider =
		config.providers.find(({ id }) => id === selectedId) ?? config.providers[0]

	useEffect(() => {
		if (activeProvider && activeProvider.id !== selectedId) {
			setSelectedId(activeProvider.id)
		} else if (!activeProvider && selectedId) {
			setSelectedId('')
		}
	}, [activeProvider, selectedId])

	const [draft, setDraft] = useState(() =>
		activeProvider ? providerDraft(activeProvider) : undefined,
	)

	useEffect(() => {
		setDraft(activeProvider ? providerDraft(activeProvider) : undefined)
	}, [activeProvider])

	const dirty = Boolean(
		activeProvider &&
			draft &&
			JSON.stringify(draft) !== JSON.stringify(providerDraft(activeProvider)),
	)

	async function saveConnection(silent = false): Promise<boolean> {
		if (!activeProvider || !draft) return false
		const name = draft.name.trim()
		if (!name) {
			toast(t('请填写供应商名称。'), AlertTriangle)
			return false
		}
		setSaving(true)
		try {
			const updated: ModelProvider = {
				...toUpdateProvider(activeProvider, draft.apiKey),
				name,
				compat: 'auto',
				format: draft.format,
				baseUrl: draft.baseUrl.trim(),
			}
			await update({
				providers: toUpdateProviders(config.providers, {
					id: activeProvider.id,
					provider: updated,
				}),
			})
			if (!silent) toast(t('供应商配置已保存'), Check)
			return true
		} catch (failure) {
			toast(readableError(failure).message, AlertTriangle)
			return false
		} finally {
			setSaving(false)
		}
	}

	async function handleAddProvider(provider: ModelProvider) {
		setSaving(true)
		try {
			await update({
				providers: [...toUpdateProviders(config.providers), provider],
			})
			setSelectedId(provider.id)
			setAddOpen(false)
			toast(t('已添加供应商「{{name}}」', { name: provider.name }), Check)
		} finally {
			setSaving(false)
		}
	}

	async function handleDeleteProvider(provider: MaskedModelProvider) {
		setSaving(true)
		try {
			const remaining = config.providers.filter(({ id }) => id !== provider.id)
			await update({ providers: toUpdateProviders(remaining) })
			setDeletingProvider(undefined)
			setSelectedId(remaining[0]?.id ?? '')
			toast(t('已删除供应商「{{name}}」', { name: provider.name }), Check)
		} catch (failure) {
			toast(readableError(failure).message, AlertTriangle)
		} finally {
			setSaving(false)
		}
	}

	async function handleSaveModel(model: ProviderModel) {
		if (!activeProvider) return
		setSaving(true)
		try {
			const exists = activeProvider.models.some(({ id }) => id === model.id)
			const nextModels = exists
				? activeProvider.models.map((item) =>
						item.id === model.id ? model : item,
					)
				: [...activeProvider.models, model]
			const base =
				dirty && draft
					? {
							...toUpdateProvider(activeProvider, draft.apiKey),
							name: draft.name.trim() || activeProvider.name,
							compat: 'auto' as const,
							format: draft.format,
							baseUrl: draft.baseUrl.trim(),
						}
					: toUpdateProvider(activeProvider)
			await update({
				providers: toUpdateProviders(config.providers, {
					id: activeProvider.id,
					provider: { ...base, models: nextModels },
				}),
			})
			setModelModal({ open: false })
			toast(exists ? t('模型已更新') : t('已添加模型'), Check)
		} finally {
			setSaving(false)
		}
	}

	async function handleAddFetchedModels(models: ProviderModel[]) {
		if (!activeProvider || !models.length) return
		setSaving(true)
		try {
			const updated: ModelProvider = {
				...toUpdateProvider(activeProvider),
				models: [...activeProvider.models, ...models],
			}
			await update({
				providers: toUpdateProviders(config.providers, {
					id: activeProvider.id,
					provider: updated,
				}),
			})
			setFetchOpen(false)
			toast(t('已添加 {{count}} 个模型', { count: models.length }), Check)
		} catch (failure) {
			toast(readableError(failure).message, AlertTriangle)
		} finally {
			setSaving(false)
		}
	}

	async function handleDeleteModel(model: ProviderModel) {
		if (!activeProvider) return
		setSaving(true)
		try {
			const updated: ModelProvider = {
				...toUpdateProvider(activeProvider),
				models: activeProvider.models.filter(({ id }) => id !== model.id),
			}
			await update({
				providers: toUpdateProviders(config.providers, {
					id: activeProvider.id,
					provider: updated,
				}),
			})
			setDeletingModel(undefined)
			toast(t('已移除模型'), Check)
		} catch (failure) {
			toast(readableError(failure).message, AlertTriangle)
		} finally {
			setSaving(false)
		}
	}

	async function handleTestModel(model: ProviderModel) {
		if (!activeProvider) return
		const key = `${activeProvider.id}:${model.id}`
		const running = activeTests.current.get(key)
		if (running) {
			running.abort()
			return
		}
		if (dirty) {
			const ok = await saveConnection(true)
			if (!ok) return
		}
		const controller = new AbortController()
		activeTests.current.set(key, controller)
		setTests((prev) => ({ ...prev, [key]: { phase: 'testing' } }))
		try {
			const call =
				model.kind === 'image'
					? window.novelive.call('model.testImage', {
							providerId: activeProvider.id,
							modelId: model.id,
						})
					: window.novelive.call('model.testText', {
							providerId: activeProvider.id,
							modelId: model.id,
						})
			controller.signal.addEventListener('abort', call.cancel, { once: true })
			const result = await call.promise
			setTests((prev) => ({ ...prev, [key]: { phase: 'done', result } }))
		} catch (failure) {
			setTests((prev) => ({
				...prev,
				[key]: {
					phase: 'done',
					error: readableError(
						controller.signal.aborted ? { code: 'cancelled' } : failure,
					),
				},
			}))
		} finally {
			activeTests.current.delete(key)
		}
	}

	async function openFetchModal() {
		if (!activeProvider) return
		if (dirty) {
			const ok = await saveConnection(true)
			if (!ok) return
		}
		setFetchOpen(true)
	}

	async function handleEnrichModels() {
		if (!activeProvider) return
		const targets = activeProvider.models.filter((item) => item.kind === 'text')
		if (!targets.length) return
		setEnriching(true)
		try {
			const response = await window.novelive.call('model.enrichModels', {
				models: targets.map((item) => ({ id: item.id, name: item.name })),
			}).promise
			const byId = new Map(response.results.map((item) => [item.id, item]))
			let matchedCount = 0
			const nextModels = activeProvider.models.map((item) => {
				if (item.kind !== 'text') return item
				const hit = byId.get(item.id)
				if (!hit?.matched) return item
				matchedCount++
				const nextVision =
					hit.vision !== undefined ? hit.vision : Boolean(item.vision)
				const { vision: _prevVision, ...rest } = item
				return {
					...rest,
					...(nextVision ? { vision: true } : {}),
					...(hit.contextWindow !== undefined
						? { contextWindow: hit.contextWindow }
						: {}),
					...(hit.maxOutputTokens !== undefined
						? { maxOutputTokens: hit.maxOutputTokens }
						: {}),
				}
			})
			if (matchedCount === 0) {
				toast(t('未在 OpenRouter 匹配到可补全的模型信息'), AlertTriangle)
				return
			}
			const base =
				dirty && draft
					? {
							...toUpdateProvider(activeProvider, draft.apiKey),
							name: draft.name.trim() || activeProvider.name,
							compat: 'auto' as const,
							format: draft.format,
							baseUrl: draft.baseUrl.trim(),
						}
					: toUpdateProvider(activeProvider)
			await update({
				providers: toUpdateProviders(config.providers, {
					id: activeProvider.id,
					provider: { ...base, models: nextModels },
				}),
			})
			if (matchedCount === targets.length) {
				toast(
					t('已从 OpenRouter 补全 {{count}} 个模型信息', {
						count: matchedCount,
					}),
					Check,
				)
			} else {
				toast(
					t('已补全 {{matched}} / {{total}} 个模型信息', {
						matched: matchedCount,
						total: targets.length,
					}),
					Check,
				)
			}
		} catch (failure) {
			toast(readableError(failure).message, AlertTriangle)
		} finally {
			setEnriching(false)
		}
	}

	async function handleMigrateLegacy() {
		setMigrating(true)
		try {
			const migrated = await migrateLegacy()
			if (migrated.providers[0]) setSelectedId(migrated.providers[0].id)
			toast(t('已从现有配置导入供应商'), Check)
		} catch (failure) {
			toast(readableError(failure).message, AlertTriangle)
		} finally {
			setMigrating(false)
		}
	}

	const legacy = hasLegacyModels(config)
	const deletingModelSlots =
		activeProvider && deletingModel
			? assignedSlotsForModel(config, activeProvider.id, deletingModel.id)
			: []

	return (
		<div className={styles.panel}>
			{legacy && (
				<Banner
					kind="info"
					icon={Sparkles}
					action={
						<Button
							size="sm"
							variant="primary"
							loading={migrating}
							onClick={() => void handleMigrateLegacy()}
						>
							{t('导入为供应商')}
						</Button>
					}
				>
					{t('检测到已有模型配置，可一键导入为供应商并保留全部角色分配。')}
				</Banner>
			)}

			{config.providers.length === 0 ? (
				<section className={`glass-panel ${styles.emptyWrap}`}>
					<span className={`glass-panel ${styles.emptyIcon}`}>
						<Server size={24} strokeWidth={1.8} aria-hidden="true" />
					</span>
					<h2 className={styles.emptyTitle}>{t('还没有添加供应商')}</h2>
					<Button
						variant="primary"
						icon={Plus}
						onClick={() => setAddOpen(true)}
					>
						{t('添加供应商')}
					</Button>
				</section>
			) : (
				<div className={styles.split}>
					<nav className={styles.rail} aria-label={t('供应商列表')}>
						{config.providers.map((provider) => {
							const active = provider.id === activeProvider?.id
							return (
								<button
									key={provider.id}
									type="button"
									className={styles.railItem}
									data-active={active || undefined}
									aria-current={active ? 'true' : undefined}
									onClick={() => setSelectedId(provider.id)}
								>
									<Server
										size={16}
										strokeWidth={1.8}
										className={styles.railIcon}
										aria-hidden="true"
									/>
									<span className={styles.railText}>
										<span className={styles.railName}>{provider.name}</span>
										<span className={styles.railSub}>
											{formatLabel(provider.format)}
										</span>
									</span>
									{!provider.apiKeyMasked && (
										<KeyRound
											size={13}
											strokeWidth={1.8}
											className={styles.railWarnIcon}
											aria-label={t('未填 Key')}
										/>
									)}
									<span className={styles.railCount}>
										{provider.models.length}
									</span>
								</button>
							)
						})}
					</nav>

					{activeProvider && draft && (
						<div className={styles.detail}>
							<section
								className={`glass-panel ${styles.card}`}
								aria-label={t('连接设置')}
							>
								<div className={styles.cardHead}>
									<div className={styles.cardHeadTitle}>
										<h2>{activeProvider.name}</h2>
										<span className={styles.countBadge}>
											{formatLabel(activeProvider.format)}
										</span>
									</div>
									<div className={styles.cardHeadActions}>
										<Button
											size="sm"
											variant="ghost"
											icon={Trash2}
											disabled={saving}
											onClick={() => setDeletingProvider(activeProvider)}
										>
											{t('删除')}
										</Button>
									</div>
								</div>
								<div className={styles.cardBody}>
									<fieldset className={styles.formGrid} disabled={saving}>
										<Field label={t('供应商名称')}>
											<TextInput
												value={draft.name}
												onChange={(name) =>
													setDraft((prev) => (prev ? { ...prev, name } : prev))
												}
											/>
										</Field>
										<Field label={t('接入点格式')}>
											<Select
												aria-label={t('接入点格式')}
												value={draft.format}
												options={formatOptions.map(([value, label]) => ({
													value,
													label: t(label),
												}))}
												onChange={(format) => {
													setDraft((prev) =>
														prev ? { ...prev, format } : prev,
													)
												}}
											/>
										</Field>
										<div className={styles.fullSpan}>
											<Field label={t('接口地址')}>
												<TextInput
													value={draft.baseUrl}
													placeholder="https://…/v1"
													onChange={(baseUrl) =>
														setDraft((prev) =>
															prev ? { ...prev, baseUrl } : prev,
														)
													}
												/>
											</Field>
										</div>
										<div className={styles.fullSpan}>
											<ApiKeyInput
												value={draft.apiKey}
												disabled={saving}
												onChange={(apiKey) =>
													setDraft((prev) =>
														prev ? { ...prev, apiKey } : prev,
													)
												}
											/>
										</div>
									</fieldset>
									{dirty && (
										<div className={styles.formActions}>
											<Button
												size="sm"
												variant="ghost"
												disabled={saving}
												onClick={() => setDraft(providerDraft(activeProvider))}
											>
												{t('还原')}
											</Button>
											<Button
												size="sm"
												variant="primary"
												loading={saving}
												onClick={() => void saveConnection()}
											>
												{t('保存')}
											</Button>
										</div>
									)}
								</div>
							</section>

							<section
								className={`glass-panel ${styles.card}`}
								aria-label={t('模型列表')}
							>
								<div className={styles.cardHead}>
									<div className={styles.cardHeadTitle}>
										<h2>{t('模型列表')}</h2>
										<span className={styles.countBadge}>
											{activeProvider.models.length}
										</span>
									</div>
									<div className={styles.cardHeadActions}>
										{activeProvider.models.some(
											(item) => item.kind === 'text',
										) && (
											<Button
												size="sm"
												variant="ghost"
												icon={Database}
												loading={enriching}
												disabled={saving || enriching}
												onClick={() => void handleEnrichModels()}
											>
												{t('补全信息')}
											</Button>
										)}
										<Button
											size="sm"
											icon={Download}
											disabled={saving || enriching || !draft.baseUrl.trim()}
											onClick={() => void openFetchModal()}
										>
											{t('获取模型')}
										</Button>
										<Button
											size="sm"
											variant="primary"
											icon={Plus}
											disabled={saving || enriching}
											onClick={() => setModelModal({ open: true })}
										>
											{t('添加模型')}
										</Button>
									</div>
								</div>

								{activeProvider.models.length === 0 ? (
									<div className={styles.modelEmpty}>
										<span>{t('该供应商下还没有添加模型')}</span>
										<div className={styles.modelEmptyActions}>
											<Button
												size="sm"
												icon={Plus}
												onClick={() => setModelModal({ open: true })}
											>
												{t('手动添加模型')}
											</Button>
											{draft.baseUrl.trim() && (
												<Button
													size="sm"
													variant="ghost"
													icon={Download}
													onClick={() => void openFetchModal()}
												>
													{t('从接口获取')}
												</Button>
											)}
										</div>
									</div>
								) : (
									<div className={styles.modelList}>
										{activeProvider.models.map((model) => {
											const key = `${activeProvider.id}:${model.id}`
											const test = tests[key]
											const testing = test?.phase === 'testing'
											const images =
												test?.result && 'generate' in test.result
													? test.result
													: undefined
											const testOk =
												test?.phase === 'done' &&
												!test.error &&
												test.result &&
												(!images ||
													Object.values(images).every((item) => item.ok))
											const slots = assignedSlotsForModel(
												config,
												activeProvider.id,
												model.id,
											)
											const display = modelDisplayName(model)
											const effectiveCtx =
												model.contextWindow ?? defaultContextWindow
											const wanUnit =
												i18n.language.startsWith('zh') ||
												i18n.language.startsWith('ja')
													? t('万')
													: undefined
											const ctxText = formatTokenCount(effectiveCtx, wanUnit)
											const outText = model.maxOutputTokens
												? formatTokenCount(model.maxOutputTokens, wanUnit)
												: ''
											const qualityLabels = {
												high: t('高'),
												medium: t('中'),
												low: t('低'),
											}
											const imageQuality =
												model.quality ?? config.models.image.quality
											const imageEdge =
												model.nativeMaxEdge ?? config.models.image.nativeMaxEdge
											const specText =
												model.kind === 'image'
													? t('质量 {{quality}} · 上限 {{edge}}', {
															quality: qualityLabels[imageQuality],
															edge: imageEdge,
														})
													: outText
														? t('{{ctx}} 上下文 · {{out}} 输出', {
																ctx: ctxText,
																out: outText,
															})
														: t('{{ctx}} 上下文 · 默认输出', {
																ctx: ctxText,
															})

											return (
												<div key={model.id} className={styles.modelItem}>
													<div className={`hover-row ${styles.modelRow}`}>
														<div className={styles.modelInfo}>
															<div className={styles.modelTitleLine}>
																<span className={styles.modelName}>
																	{display}
																</span>
																{display !== model.name && (
																	<span className={styles.modelIdMono}>
																		{model.name}
																	</span>
																)}
																{slots.map((slot) => (
																	<Chip key={slot}>
																		{t(coreSlotLabels[slot])}
																	</Chip>
																))}
															</div>
														</div>
														<div className={styles.modelSpecs}>
															<span className={styles.specText}>
																{specText}
															</span>
															{model.kind === 'image' ? (
																<Tooltip text={t('图片模型')}>
																	<span
																		role="img"
																		className={styles.capIcon}
																		aria-label={t('图片模型')}
																	>
																		<Image
																			size={15}
																			strokeWidth={1.8}
																			aria-hidden="true"
																		/>
																	</span>
																</Tooltip>
															) : model.vision ? (
																<Tooltip text={t('支持识图')}>
																	<span
																		role="img"
																		className={styles.capIcon}
																		aria-label={t('支持识图')}
																	>
																		<Eye
																			size={15}
																			strokeWidth={1.8}
																			aria-hidden="true"
																		/>
																	</span>
																</Tooltip>
															) : null}
														</div>
														<div className={styles.modelActions}>
															<Button
																size="sm"
																variant="ghost"
																icon={testing ? X : Cable}
																onClick={() => void handleTestModel(model)}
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
															<IconButton
																icon={PenLine}
																label={t('编辑模型')}
																disabled={saving || enriching}
																onClick={() =>
																	setModelModal({ open: true, editing: model })
																}
															/>
															<IconButton
																icon={Trash2}
																label={t('删除模型')}
																disabled={saving || enriching}
																onClick={() => setDeletingModel(model)}
															/>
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
								)}
							</section>
						</div>
					)}
				</div>
			)}

			<AddProviderModal
				open={addOpen}
				busy={saving}
				onClose={() => setAddOpen(false)}
				onSubmit={handleAddProvider}
			/>

			{activeProvider && (
				<>
					<EditModelModal
						open={modelModal.open}
						provider={activeProvider}
						editing={modelModal.editing}
						defaultQuality={config.models.image.quality}
						defaultNativeMaxEdge={config.models.image.nativeMaxEdge}
						busy={saving}
						onClose={() => setModelModal({ open: false })}
						onSubmit={handleSaveModel}
					/>
					<FetchModelsModal
						open={fetchOpen}
						provider={activeProvider}
						busy={saving}
						onClose={() => setFetchOpen(false)}
						onAdd={handleAddFetchedModels}
					/>
				</>
			)}

			<ConfirmDialog
				open={Boolean(deletingProvider)}
				title={t('删除供应商')}
				message={
					deletingProvider
						? t('删除「{{name}}」后，使用该供应商的模型角色将变为未分配。', {
								name: deletingProvider.name,
							})
						: ''
				}
				confirmLabel={t('删除')}
				danger
				onCancel={() => setDeletingProvider(undefined)}
				onConfirm={() => {
					if (deletingProvider) void handleDeleteProvider(deletingProvider)
				}}
			/>

			<ConfirmDialog
				open={Boolean(deletingModel)}
				title={t('移除模型')}
				message={
					deletingModel
						? deletingModelSlots.length > 0
							? t(
									'「{{name}}」当前已分配给 {{roles}}，移除后对应角色将变为未分配。',
									{
										name: modelDisplayName(deletingModel),
										roles: deletingModelSlots
											.map((slot) => t(coreSlotLabels[slot]))
											.join(t('、')),
									},
								)
							: t('确定移除模型「{{name}}」吗？', {
									name: modelDisplayName(deletingModel),
								})
						: ''
				}
				confirmLabel={t('移除')}
				danger
				onCancel={() => setDeletingModel(undefined)}
				onConfirm={() => {
					if (deletingModel) void handleDeleteModel(deletingModel)
				}}
			/>
		</div>
	)
}
