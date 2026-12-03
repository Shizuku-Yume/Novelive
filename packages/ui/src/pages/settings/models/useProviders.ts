import {
	type CommandOutput,
	type ConfigUpdate,
	type MaskedConfig,
	type MaskedModelProvider,
	type ModelProvider,
	type ProviderModel,
	roleModelDefaults,
} from '@novelive/creator/contract'
import { AlertTriangle, Check } from 'lucide-react'
import { useEffect, useRef, useState } from 'react'
import { useToast } from '../../../components/Toast'
import { formatErrorText, humanizeError } from '../../../format/errors'
import { msg, scoped } from '../../../i18n'
import { type TestError, testError } from '../test-error'
import { hasLegacyModels, toUpdateProvider, toUpdateProviders } from './presets'

/** 迁移报告里的生产角色名（与 RolesTab 的细分角色表同源）。 */
const migrationRoleNames: Record<string, string> = {
	organizer: msg('整理'),
	director: msg('主控'),
	writer: msg('写手'),
	'reviewer-script': msg('审稿'),
	artist: msg('美术导演'),
	'painter-portrait': msg('立绘画师'),
	'painter-scene': msg('场景画师'),
	'painter-variant': msg('差分画师'),
	'reviewer-visual': msg('视觉审核'),
	'illustration-screening': msg('EPUB 插图筛选'),
}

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
	onDirtyChange,
}: {
	config: MaskedConfig
	addSignal: number
	update(patch: ConfigUpdate): Promise<MaskedConfig>
	migrateLegacy(): Promise<MaskedConfig>
	onDirtyChange?(dirty: boolean): void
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
	// 未保存的连接草稿在切换供应商前先确认（CFG-6）：
	// pendingProvider 是等待确认的目标供应商。
	const [pendingProvider, setPendingProvider] = useState<MaskedModelProvider>()
	// 新建供应商 / 迁移完成后同样要切走当前选择（CFG-6）：
	// 目标还不存在于 config.providers，无法用 pendingProvider 表达，
	// 这里记下目标 id，经同一个确认对话框走「保存并切换 / 放弃修改」。
	const [pendingSelectId, setPendingSelectId] = useState<string>()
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

	// 草稿只随「确认的切换」重建：pendingProvider 确认前点击新供应商
	// 不会触发 activeProvider 变化，未保存的编辑不会被静默丢弃（CFG-6）。
	useEffect(() => {
		setDraft(activeProvider ? providerDraft(activeProvider) : undefined)
	}, [activeProvider])

	function requestSelectProvider(provider: MaskedModelProvider) {
		if (provider.id === activeProvider?.id) {
			setSelectedId(provider.id)
			return
		}
		if (dirty) {
			setPendingProvider(provider)
			return
		}
		setSelectedId(provider.id)
	}

	function discardPendingSwitch() {
		setPendingProvider(undefined)
		// 取消确认时，被拦下的新建/迁移一并作废：既未写库也未切换，
		// 供应商回到未添加状态，与「取消 = 什么都不发生」的直觉一致。
		if (pendingSelectId && pendingSelectId !== '__migrate__')
			pendingAdds.delete(pendingSelectId)
		setPendingSelectId(undefined)
	}

	async function confirmPendingSwitch(action: 'save' | 'discard') {
		const target = pendingProvider
		const targetId = pendingSelectId
		if (!target && !targetId) return
		await finishPendingSwitch(action, target, targetId)
	}

	// 被确认框拦下的新建供应商：确认/取消前不写入配置。
	// Map 放进 ref 随 hook 实例生灭，不泄漏到会话外。
	const pendingAdds = useRef(new Map<string, ModelProvider>()).current
	// saveConnection 成功后的最新配置：链式写入不能回读过期 props。
	const lastSavedConfig = useRef<MaskedConfig | null>(null)

	const dirty = Boolean(
		activeProvider &&
			draft &&
			JSON.stringify(draft) !== JSON.stringify(providerDraft(activeProvider)),
	)

	useEffect(() => {
		onDirtyChange?.(dirty)
	}, [dirty, onDirtyChange])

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
			const saved = await update({
				providers: toUpdateProviders(config.providers, {
					id: activeProvider.id,
					provider: updated,
				}),
			})
			// 保存后的最新配置留档：「保存并切换」后续写新建供应商时
			// 必须基于它而不是过期的 config prop，否则刚保存的连接被覆盖。
			lastSavedConfig.current = saved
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
		// 当前连接草稿未保存时，切去新供应商与点击 rail 同等对待：
		// 先经确认对话框显式保存或放弃，绝不静默丢弃草稿（CFG-6）。
		// 新建与新供应商落盘分两步，取消确认不会留下建了一半的供应商。
		if (dirty && activeProvider) {
			pendingAdds.set(provider.id, provider)
			setPendingSelectId(provider.id)
			return
		}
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

	// 确认对话框点击「保存并切换 / 放弃修改」后要完成的切走动作：
	// rail 点击目标是已存在的供应商，新建/迁移的目标可能尚未写入 config。
	async function finishPendingSwitch(
		action: 'save' | 'discard',
		target: MaskedModelProvider | undefined,
		targetId: string | undefined,
	) {
		if (action === 'save') {
			const ok = await saveConnection(true)
			// 保存失败时保留确认对话框：创作者可以改用「放弃修改」或取消。
			if (!ok) return
		}
		setPendingProvider(undefined)
		if (target) {
			setSelectedId(target.id)
			return
		}
		setPendingSelectId(undefined)
		if (targetId === '__migrate__') {
			void runMigrateLegacy()
			return
		}
		if (targetId) {
			const pending = pendingAdds.get(targetId)
			pendingAdds.delete(targetId)
			if (!pending) return
			setSaving(true)
			try {
				await update({
					providers: [
						...toUpdateProviders((lastSavedConfig.current ?? config).providers),
						pending,
					],
				})
				setSelectedId(pending.id)
				setAddOpen(false)
				toast(t('已添加供应商「{{name}}」', { name: pending.name }), Check)
			} catch (failure) {
				toast(formatErrorText(humanizeError(failure)), AlertTriangle)
			} finally {
				setSaving(false)
			}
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

	// 测试/获取模型需要已保存的连接：脏草稿会先落盘（CFG-6）。
	// 这个副作用必须让创作者看得见——toast 明说「已先保存连接设置」，
	// 不再静默写入可能只想试用的 API Key。
	async function saveConnectionForAction(): Promise<boolean> {
		const ok = await saveConnection(true)
		if (ok) toast(t('已先保存连接设置'), Check)
		return ok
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
			const ok = await saveConnectionForAction()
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
			const ok = await saveConnectionForAction()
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
		// 迁移会把选择切到导入出的第一个供应商：当前草稿未保存时
		// 与 rail 切换同等对待，先经确认对话框显式保存或放弃（CFG-6）。
		// 迁移本身在确认之后才开始，取消确认不会留下迁了一半的配置。
		if (dirty && activeProvider) {
			setPendingSelectId('__migrate__')
			return
		}
		await runMigrateLegacy()
	}

	async function runMigrateLegacy() {
		setMigrating(true)
		try {
			const migrated = await migrateLegacy()
			if (migrated.providers[0]) setSelectedId(migrated.providers[0].id)
			// CFG-3：迁移逐槽汇报。旧槽有连接但无模型名的角色迁移后仍未分配，
			// 用预检表给出每个角色卡在哪一步，而不是静默跳过。
			const preflight = await window.novelive
				.call('config.preflight', {})
				.promise.catch(() => undefined)
			const stuck = (preflight?.roles ?? []).filter(
				(row) => row.role in roleModelDefaults && row.problems.length > 0,
			)
			if (!preflight || stuck.length === 0) {
				toast(t('已从现有配置导入供应商'), Check)
			} else {
				toast(
					t('已导入供应商，{{count}} 个角色仍未就绪：{{roles}}', {
						count: stuck.length,
						roles: stuck
							.map((row) => t(migrationRoleNames[row.role] ?? row.role))
							.join(t('、')),
					}),
					AlertTriangle,
				)
			}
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
		pendingProvider,
		pendingSelectId,
		requestSelectProvider,
		discardPendingSwitch,
		confirmPendingSwitch,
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
