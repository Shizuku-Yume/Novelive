import type {
	ConfigUpdate,
	MaskedConfig,
	ModelAssignments,
	ModelProvider,
	ModelSlot,
	ProviderModel,
	TextSlot,
} from '@novelive/creator/contract'
import { Download, PenLine } from 'lucide-react'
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
	resolveCatalogCapabilities,
	toUpdateProviders,
} from '../settings/models/presets'
import { testError } from '../settings/test-error'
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
	// 掩码「••••」只对自己的供应商有效（views.ts 按 id 回填旧 Key）；
	// 没有既有供应商时若沿用 legacy 槽位的掩码，会把哨兵写进新供应商、
	// 服务端解析成空 Key，于是校验永远放不出「请填写 API Key」。
	const [apiKey, setApiKey] = useState<string>(
		existing ? existing.apiKeyMasked : '',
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
	// 测试失败后主按钮保持重试，「仍然继续」作为明确的次要选择出现。
	const [testFailed, setTestFailed] = useState(false)
	const operation = useRef<AbortController | undefined>(undefined)
	useEffect(() => () => operation.current?.abort(), [])

	async function buildPatch(): Promise<{
		patch: ConfigUpdate
		firstTextModelId?: string
		imageModelId?: string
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
				const catalog = await resolveCatalogCapabilities(modelName, format)
				if (catalog.contextWindow === null) {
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
					...(vision || catalog.vision ? { vision: true } : {}),
					contextWindow: catalog.contextWindow,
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
		let imageModelId: string | undefined
		const imageName = names.image.trim()
		if (imageName) {
			imageModelId = await ensureModel(imageName, 'image')
			assignments.image = { providerId, modelId: imageModelId }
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
			imageModelId,
		}
	}

	async function fetchRemote() {
		if (fetching || busy || !baseUrl.trim()) return
		// 拉取前连接设置会先落盘（按钮旁的说明写明这一点）；
		// 地址或 Key 无效时一个字都不写，行内报错与提交同口径。
		const invalid = validateConnection()
		if (invalid) {
			setError({ message: invalid })
			return
		}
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
			setError(testError(failure))
		} finally {
			setFetching(false)
		}
	}

	// 一个模型名都没填时主按钮等同跳过：一个字符都不写入配置，
	// 避免在设置里留下空壳供应商（CFG-4）。
	function untouched() {
		return (
			!names.fast.trim() &&
			!names.main.trim() &&
			!names.writing.trim() &&
			!names.visual.trim() &&
			!names.image.trim()
		)
	}

	// 部分填写时先校验再保存：接口地址必须是 http(s)、Key 不能为空；
	// 文案与 test-error 的测试语境同口径。连接校验单独可调用：
	// 「获取模型」也要先落盘连接设置，但不做文本模型必填检查。
	function validateConnection(): string | undefined {
		const trimmedUrl = baseUrl.trim()
		let parsed: URL | undefined
		try {
			parsed = new URL(trimmedUrl)
		} catch {
			parsed = undefined
		}
		if (
			!parsed ||
			(parsed.protocol !== 'http:' && parsed.protocol !== 'https:')
		) {
			return t('接口地址无效，请检查接口地址。')
		}
		if (!apiKey.trim()) {
			return t('请填写 API Key。')
		}
		return undefined
	}

	function validate(): string | undefined {
		const connection = validateConnection()
		if (connection) return connection
		if (
			!names.fast.trim() &&
			!names.main.trim() &&
			!names.writing.trim() &&
			!names.visual.trim()
		) {
			return t('请至少填写一个文本模型。')
		}
		return undefined
	}

	// 主流程：校验 → 写入 → 测第一个文本模型（probeCapabilities 验证生产
	// 依赖的强制工具调用与严格 schema）→ 填了图片模型再测图片模型；全部
	// 通过才进入下一步，任一失败就地展示并给出「仍然继续」的明确选择。
	async function submit() {
		if (operation.current) return
		if (untouched()) {
			onDone()
			return
		}
		const invalid = validate()
		if (invalid) {
			setError({ message: invalid })
			setTestFailed(false)
			return
		}
		const active = new AbortController()
		operation.current = active
		setBusy(true)
		setError(undefined)
		setTestFailed(false)
		try {
			const { patch, firstTextModelId, imageModelId } = await buildPatch()
			await update(patch)
			active.signal.throwIfAborted()
			if (!firstTextModelId) {
				setError({ message: t('请至少填写一个文本模型。') })
				return
			}
			const request = window.novelive.call('model.testText', {
				providerId,
				modelId: firstTextModelId,
				probeCapabilities: true,
			})
			active.signal.addEventListener('abort', request.cancel, { once: true })
			const testResult = await request.promise
			active.signal.throwIfAborted()
			// 生产依赖强制工具调用与严格 schema：探测显式不支持时按测试
			// 失败处理（行内错误 + 仍然继续），不把坏连接带进生产（ONB-1）。
			for (const [capability, copy] of [
				[
					'forced_tool',
					t('该模型不支持制作必需的强制工具调用，请更换模型或供应商。'),
				],
				[
					'strict_schema',
					t('该模型不支持制作必需的严格结构化输出，请更换模型或供应商。'),
				],
			] as const) {
				const probed = testResult.capabilities?.[capability]
				if (probed && !probed.supported) {
					throw {
						code: 'unsupported',
						localized: true,
						message: copy,
						...(probed.detail ? { detail: probed.detail } : {}),
					}
				}
			}
			active.signal.throwIfAborted()
			if (imageModelId) {
				const imageRequest = window.novelive.call('model.testImage', {
					providerId,
					modelId: imageModelId,
				})
				active.signal.addEventListener('abort', imageRequest.cancel, {
					once: true,
				})
				const imageResult = await imageRequest.promise
				active.signal.throwIfAborted()
				const failed = [
					imageResult.generate,
					imageResult.transparent,
					imageResult.edit,
				].find((capability) => !capability.ok)
				if (failed && !failed.ok) {
					throw { code: failed.error.code, message: failed.error.message }
				}
			}
			onDone()
		} catch (cause) {
			if (!active.signal.aborted) {
				setError(testError(cause))
				setTestFailed(true)
			}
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
				void submit()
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
								onChange={setProviderName}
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
								onChange={setFormat}
							/>
						</Field>
					</div>
					<Field label={t('接口地址')}>
						<TextInput
							value={baseUrl}
							placeholder="https://…/v1"
							autoComplete="off"
							onChange={setBaseUrl}
						/>
					</Field>
					<ApiKeyInput
						value={apiKey}
						providerId={existing?.id}
						savedLength={existing?.apiKeyLength}
						onChange={setApiKey}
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
							<span className={styles.fetchHint}>
								{t('获取前会先保存连接设置')}
							</span>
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
										onChange={(value) =>
											setNames((previous) => ({ ...previous, [slot]: value }))
										}
									/>
								) : (
									<TextInput
										value={names[slot]}
										placeholder={t('模型 ID')}
										autoComplete="off"
										onChange={(value) =>
											setNames((previous) => ({ ...previous, [slot]: value }))
										}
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

				{error && (
					<div className={styles.modelFailure}>
						<ErrorNotice message={error.message} detail={error.detail} />
						{testFailed && (
							<Button size="sm" variant="ghost" onClick={onDone}>
								{t('仍然继续')}
							</Button>
						)}
					</div>
				)}
			</fieldset>
		</form>
	)
}
