import type {
	CommandOutput,
	ConfigUpdate,
	MaskedConfig,
	MaskedModelProvider,
	ModelProvider,
	ProviderModel,
} from '@novelive/creator/contract'
import { AlertTriangle, Check } from 'lucide-react'
import { useEffect, useRef, useState } from 'react'
import { useToast } from '../../../components/Toast'
import { formatErrorText, humanizeError } from '../../../format/errors'
import { scoped } from '../../../i18n'
import { type TestError, testError } from '../test-error'
import { hasLegacyModels, toUpdateProvider, toUpdateProviders } from './presets'

const t = scoped('settings')

export type ImageTests = CommandOutput<'model.testImage'>
export type ModelTestState = {
	phase: 'testing' | 'done'
	result?: CommandOutput<'model.testText'> | ImageTests
	error?: TestError
}

export type ProviderDraft = ReturnType<typeof providerDraft>

export function providerDraft(provider: MaskedModelProvider) {
	return {
		name: provider.name,
		format: provider.format,
		baseUrl: provider.baseUrl,
		apiKey: provider.apiKeyMasked as string,
	}
}

export function useProviders({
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
			toast(formatErrorText(humanizeError(failure)), AlertTriangle)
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
		} catch (failure) {
			toast(formatErrorText(humanizeError(failure)), AlertTriangle)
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
			toast(formatErrorText(humanizeError(failure)), AlertTriangle)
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
		} catch (failure) {
			toast(formatErrorText(humanizeError(failure)), AlertTriangle)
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
			toast(formatErrorText(humanizeError(failure)), AlertTriangle)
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
			toast(formatErrorText(humanizeError(failure)), AlertTriangle)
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
					error: testError(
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
				providerId: activeProvider.id,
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
			const toastFailedSources = () => {
				for (const failed of response.failedSources ?? []) {
					toast(
						t('{{source}} 补全失败：{{message}}', {
							source: failed.source,
							message: failed.message,
						}),
						AlertTriangle,
					)
				}
			}
			if (matchedCount === 0) {
				toast(t('未在模型目录中匹配到可补全的模型信息'), AlertTriangle)
				toastFailedSources()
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
					t('已补全 {{count}} 个模型信息', {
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
			toastFailedSources()
		} catch (failure) {
			toast(formatErrorText(humanizeError(failure)), AlertTriangle)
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
			toast(formatErrorText(humanizeError(failure)), AlertTriangle)
		} finally {
			setMigrating(false)
		}
	}

	const legacy = hasLegacyModels(config)

	return {
		selectedId,
		setSelectedId,
		addOpen,
		setAddOpen,
		modelModal,
		setModelModal,
		fetchOpen,
		setFetchOpen,
		deletingProvider,
		setDeletingProvider,
		deletingModel,
		setDeletingModel,
		saving,
		enriching,
		migrating,
		tests,
		activeProvider,
		draft,
		setDraft,
		dirty,
		legacy,
		saveConnection,
		handleAddProvider,
		handleDeleteProvider,
		handleSaveModel,
		handleAddFetchedModels,
		handleDeleteModel,
		handleTestModel,
		openFetchModal,
		handleEnrichModels,
		handleMigrateLegacy,
	}
}
