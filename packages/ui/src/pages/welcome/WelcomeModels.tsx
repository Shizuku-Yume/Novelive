import type {
	ConfigUpdate,
	MaskedConfig,
	ModelAssignments,
	ModelProvider,
	ModelSlot,
	ProviderModel,
	TextSlot,
} from '@novelive/creator/contract'
import { Cable, Check, Download, PenLine } from 'lucide-react'
import { useEffect, useRef, useState } from 'react'
import { Button } from '../../components/Button'
import { ErrorNotice } from '../../components/Feedback'
import { Field, Select, TextInput } from '../../components/Form'
import { msg, scoped } from '../../i18n'
import {
	ApiKeyInput,
	formatLabel,
	formatOptions,
} from '../settings/ModelFields'
import {
	findAssignedModel,
	toUpdateProviders,
} from '../settings/models/presets'
import { readableError } from '../settings/SettingsPage'
import styles from './WelcomePage.module.css'

const t = scoped('welcome')
const textSlots: readonly [TextSlot, string][] = [
	['fast', msg('快速模型')],
	['main', msg('主模型')],
	['writing', msg('写作模型')],
	['visual', msg('视觉模型')],
]

function initialSlotModel(config: MaskedConfig, slot: ModelSlot): string {
	return (
		findAssignedModel(config, slot)?.model.name ??
		config.models[slot].model.trim()
	)
}

export function WelcomeModels({
	config,
	update,
	onDone,
}: {
	config: MaskedConfig
	update(patch: ConfigUpdate): Promise<MaskedConfig>
	onDone(): void
}) {
	const existing = config.providers[0]
	const [providerId] = useState(() => existing?.id ?? crypto.randomUUID())
	const [providerName, setProviderName] = useState(existing?.name ?? '')
	const [format, setFormat] = useState<ModelProvider['format']>(
		existing?.format ?? config.models.fast.format,
	)
	const [baseUrl, setBaseUrl] = useState(
		existing?.baseUrl ?? config.models.fast.baseUrl,
	)
	const [apiKey, setApiKey] = useState<string>(
		existing?.apiKeyMasked ?? config.models.fast.apiKeyMasked,
	)
	const [names, setNames] = useState({
		fast: initialSlotModel(config, 'fast'),
		main: initialSlotModel(config, 'main'),
		writing: initialSlotModel(config, 'writing'),
		visual: initialSlotModel(config, 'visual'),
		image: initialSlotModel(config, 'image'),
	})
	const [remoteModels, setRemoteModels] = useState<string[]>([])
	const [manualInput, setManualInput] = useState(false)
	const [fetching, setFetching] = useState(false)
	const [busy, setBusy] = useState(false)
	const [error, setError] = useState<{ message: string; detail?: string }>()
	const [tested, setTested] = useState(false)
	const operation = useRef<AbortController | undefined>(undefined)
	useEffect(() => () => operation.current?.abort(), [])

	async function buildPatch(): Promise<{
		patch: ConfigUpdate
		firstTextModelId?: string
	}> {
		const trimmedUrl = baseUrl.trim()
		const finalName = providerName.trim() || t('默认供应商')
		const prevModels = existing?.models ?? []
		const nextModels: ProviderModel[] = [...prevModels]
		const assignments: ModelAssignments = { ...config.assignments }

		async function ensureModel(
			modelName: string,
			kind: 'text' | 'image',
			vision = false,
		): Promise<string> {
			const hit = nextModels.find(
				(item) => item.kind === kind && item.name === modelName,
			)
			if (hit) {
				if (vision && !hit.vision) {
					const idx = nextModels.indexOf(hit)
					nextModels[idx] = { ...hit, vision: true }
				}
				return hit.id
			}
			const id = crypto.randomUUID()
			if (kind === 'image') {
				nextModels.push({ id, name: modelName, kind: 'image' })
			} else {
				const contextWindow = await window.novelive.call(
					'model.suggestContextWindow',
					{ model: modelName, format, compat: 'auto' },
				).promise
				if (contextWindow === null) {
					throw {
						code: 'invalid_config',
						localized: true,
						message: t(
							'无法确定模型 {{model}} 的上下文长度，请改在模型配置中手动添加。',
							{
								model: modelName,
							},
						),
					}
				}
				nextModels.push({
					id,
					name: modelName,
					kind: 'text',
					...(vision ? { vision: true } : {}),
					contextWindow,
				})
			}
			return id
		}

		let firstTextModelId: string | undefined
		for (const [slot] of textSlots) {
			const modelName = names[slot].trim()
			if (!modelName) continue
			const modelId = await ensureModel(modelName, 'text', slot === 'visual')
			assignments[slot] = { providerId, modelId }
			if (!firstTextModelId) firstTextModelId = modelId
		}
		const imageName = names.image.trim()
		if (imageName) {
			const modelId = await ensureModel(imageName, 'image')
			assignments.image = { providerId, modelId }
		}

		const provider: ModelProvider = {
			id: providerId,
			name: finalName,
			compat: 'auto',
			format,
			baseUrl: trimmedUrl,
			apiKey,
			models: nextModels,
		}
		const hasExisting = config.providers.some(({ id }) => id === providerId)
		const providers = hasExisting
			? toUpdateProviders(config.providers, { id: providerId, provider })
			: [...toUpdateProviders(config.providers), provider]

		return {
			patch: { providers, assignments },
			firstTextModelId,
		}
	}

	async function fetchRemote() {
		if (fetching || busy || !baseUrl.trim()) return
		setFetching(true)
		setError(undefined)
		try {
			const { patch } = await buildPatch()
			await update(patch)
			const { models } = await window.novelive.call(
				'model.fetchProviderModels',
				{ providerId },
			).promise
			const ids = models.map((item) => item.id)
			setRemoteModels(ids)
			setManualInput(false)
			if (ids.length === 0) {
				setError({ message: t('接口未返回可用模型，请手动填写模型 ID。') })
			}
		} catch (failure) {
			setError(readableError(failure))
		} finally {
			setFetching(false)
		}
	}

	async function save(test: boolean) {
		if (operation.current) return
		const active = new AbortController()
		operation.current = active
		setBusy(true)
		setError(undefined)
		setTested(false)
		try {
			const { patch, firstTextModelId } = await buildPatch()
			await update(patch)
			active.signal.throwIfAborted()
			if (test) {
				if (!firstTextModelId) {
					setError({ message: t('请至少填写一个文本模型后再测试。') })
					return
				}
				const request = window.novelive.call('model.testText', {
					providerId,
					modelId: firstTextModelId,
				})
				active.signal.addEventListener('abort', request.cancel, { once: true })
				await request.promise
				active.signal.throwIfAborted()
				setTested(true)
			} else {
				onDone()
			}
		} catch (cause) {
			if (!active.signal.aborted) setError(readableError(cause))
		} finally {
			operation.current = undefined
			setBusy(false)
		}
	}

	const useSelect = remoteModels.length > 0 && !manualInput
	const remoteOptions = (current: string) => {
		const all =
			current && !remoteModels.includes(current)
				? [current, ...remoteModels]
				: remoteModels
		return [
			{ value: '', label: t('暂不配置') },
			...all.map((id) => ({ value: id, label: id })),
		]
	}

	return (
		<form
			id="welcome-model-config"
			onSubmit={(event) => {
				event.preventDefault()
				void save(false)
			}}
		>
			<fieldset className={styles.modelForm} disabled={busy}>
				<div className={styles.modelSection}>
					<div className={styles.modelSectionHead}>
						<span className="label-caps label-caps-zh">{t('供应商')}</span>
					</div>
					<div className={styles.modelGrid}>
						<Field label={t('供应商名称')}>
							<TextInput
								value={providerName}
								placeholder={t('例如中转站或官方服务名')}
								autoComplete="off"
								onChange={(value) => {
									setProviderName(value)
									setTested(false)
								}}
							/>
						</Field>
						<Field label={t('接入点格式')}>
							<Select
								aria-label={t('接入点格式')}
								value={format}
								options={formatOptions.map(([value]) => ({
									value,
									label: formatLabel(value),
								}))}
								onChange={(value) => {
									setFormat(value)
									setTested(false)
								}}
							/>
						</Field>
					</div>
					<Field label={t('接口地址')}>
						<TextInput
							value={baseUrl}
							placeholder="https://…/v1"
							autoComplete="off"
							onChange={(value) => {
								setBaseUrl(value)
								setTested(false)
							}}
						/>
					</Field>
					<ApiKeyInput
						value={apiKey}
						onChange={(value) => {
							setApiKey(value)
							setTested(false)
						}}
					/>
				</div>

				<div className={styles.modelSection}>
					<div className={styles.modelSectionHead}>
						<span className="label-caps label-caps-zh">{t('模型分配')}</span>
						<div className={styles.modelSectionActions}>
							{remoteModels.length > 0 && (
								<Button
									size="sm"
									variant="ghost"
									icon={PenLine}
									onClick={() => setManualInput((value) => !value)}
								>
									{manualInput ? t('列表选择') : t('手动输入')}
								</Button>
							)}
							<Button
								size="sm"
								icon={Download}
								loading={fetching}
								disabled={!baseUrl.trim() || busy}
								onClick={() => void fetchRemote()}
							>
								{t('获取模型')}
							</Button>
						</div>
					</div>
					<div className={styles.modelGrid}>
						{textSlots.map(([slot, title]) => (
							<Field key={slot} label={t(title)}>
								{useSelect ? (
									<Select
										aria-label={t(title)}
										value={names[slot]}
										options={remoteOptions(names[slot])}
										onChange={(value) => {
											setNames((previous) => ({ ...previous, [slot]: value }))
											setTested(false)
										}}
									/>
								) : (
									<TextInput
										value={names[slot]}
										placeholder={t('模型 ID')}
										autoComplete="off"
										onChange={(value) => {
											setNames((previous) => ({ ...previous, [slot]: value }))
											setTested(false)
										}}
									/>
								)}
							</Field>
						))}
						<div className={styles.modelFullSpan}>
							<Field label={t('图片模型')}>
								{useSelect ? (
									<Select
										aria-label={t('图片模型')}
										value={names.image}
										options={remoteOptions(names.image)}
										onChange={(value) =>
											setNames((previous) => ({ ...previous, image: value }))
										}
									/>
								) : (
									<TextInput
										value={names.image}
										placeholder={t('图片模型 ID（可选）')}
										autoComplete="off"
										onChange={(value) =>
											setNames((previous) => ({ ...previous, image: value }))
										}
									/>
								)}
							</Field>
						</div>
					</div>
				</div>

				<div className={styles.modelTest}>
					<Button
						size="sm"
						icon={Cable}
						loading={busy}
						onClick={() => void save(true)}
					>
						{t('测试连接')}
					</Button>
					{tested && (
						<span role="status" className={styles.testOk}>
							<Check size={14} strokeWidth={1.8} aria-hidden="true" />
							{t('连接成功')}
						</span>
					)}
				</div>
				{error && <ErrorNotice message={error.message} detail={error.detail} />}
			</fieldset>
		</form>
	)
}
