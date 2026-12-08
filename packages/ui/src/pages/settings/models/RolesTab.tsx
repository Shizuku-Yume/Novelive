import {
	type CommandOutput,
	type ConfigUpdate,
	type MaskedConfig,
	type ModelRef,
	type ModelSlot,
	type PreflightRole,
	type ProductionRole,
	type RoleModelBinding,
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
	X,
	Zap,
} from 'lucide-react'
import { useEffect, useMemo, useRef, useState } from 'react'
import { Button, Spinner } from '../../../components/Button'
import { Collapse } from '../../../components/Collapse'
import { Banner } from '../../../components/Extended'
import { Details } from '../../../components/Feedback'
import { CompactSelect } from '../../../components/Form'
import { usePreflight } from '../../../components/ModelPreflightNotice'
import { useToast } from '../../../components/Toast'
import { formatErrorText, humanizeError } from '../../../format/errors'
import { msg, scoped } from '../../../i18n'
import { ImageResults } from '../SettingsPage'
import { type TestError, testError } from '../test-error'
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
	error?: TestError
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

/** 预检问题 → 本地化短语（settings 命名空间；与 components 里的横幅措辞同源）。 */
const problemCopy: Record<string, string> = {
	missing_model: msg('未分配模型'),
	missing_key: msg('未填写 API Key'),
	missing_url: msg('接口地址无效'),
	missing_context: msg('上下文长度未知'),
	vision_required: msg('需要支持识图的模型'),
}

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

const visionProductionRoles: Partial<Record<ProductionRole, true>> = {
	'reviewer-visual': true,
	'illustration-screening': true,
}

function encodeRef(ref: ModelRef | null | undefined): string {
	return ref ? `${ref.providerId}::${ref.modelId}` : ''
}

function decodeRef(value: string): ModelRef | null {
	if (!value) return null
	const sep = value.indexOf('::')
	if (sep <= 0) return null
	return { providerId: value.slice(0, sep), modelId: value.slice(sep + 2) }
}

function encodeRoleBinding(
	binding: RoleModelBinding | undefined,
	fallback: TextSlot,
): string {
	if (typeof binding === 'object' && binding !== null) {
		return `ref:${encodeRef(binding)}`
	}
	return `slot:${binding ?? fallback}`
}

function decodeRoleBinding(value: string): RoleModelBinding | null {
	if (value.startsWith('ref:')) return decodeRef(value.slice(4))
	if (value.startsWith('slot:')) return value.slice(5) as TextSlot
	return null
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
	// 预检表是「各角色实际用什么」的唯一权威来源（CFG-2）：
	// 分配变化后重取，细分角色行直接渲染它的 source/provider/model/problems。
	const { preflight, refresh: refreshPreflight } = usePreflight()
	const preflightByRole = useMemo(() => {
		const map = new Map<string, PreflightRole>()
		for (const row of preflight?.roles ?? []) {
			if (!map.has(row.role)) map.set(row.role, row)
		}
		return map
	}, [preflight])
	// 槽位级问题 = 落到该槽的所有生产角色的问题并集（直接绑具体供应商模型的
	// 细分角色不挂回核心槽，避免把细分角色的问题误报到核心槽位）。
	const slotProblems = useMemo(() => {
		const map = new Map<ModelSlot, Set<string>>()
		for (const row of preflight?.roles ?? []) {
			if (!(row.role in roleModelDefaults)) continue
			const override = config.production.roleModels[row.role as ProductionRole]
			if (typeof override === 'object' && override !== null) continue
			const entry = map.get(row.slot) ?? new Set<string>()
			for (const { problem } of row.problems) entry.add(problem)
			if (entry.size) map.set(row.slot, entry)
		}
		const imageRow = preflight?.roles.find((row) => row.role === 'image')
		if (imageRow?.problems.length) {
			const entry = map.get('image') ?? new Set<string>()
			for (const { problem } of imageRow.problems) entry.add(problem)
			map.set('image', entry)
		}
		return map
	}, [preflight, config.production.roleModels])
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
			refreshPreflight()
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
					error: testError(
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

	// 生产角色里带问题的行：未分配、缺 Key、缺上下文、不识图……
	// 迁移留下的空槽、供应商删除后的回落都在这里现形（CFG-2/CFG-3）。
	// 图片模型虽然不属于生产角色，坏了同样让制作走到半路才失败，
	// 与 ModelPreflightNotice 的汇总口径一致地并入顶部横幅计数（CFG-3）。
	const brokenRows = (preflight?.roles ?? []).filter(
		(row) =>
			(row.role in roleModelDefaults || row.role === 'image') &&
			row.problems.length > 0,
	)
	// 横幅要写出每个角色卡在哪一步：问题短语去重后接在角色名后面。
	const brokenSummary = brokenRows
		.map((row) => {
			const entry = productionRoles.find(([role]) => role === row.role)
			const name =
				row.role === 'image' ? t('图片模型') : entry ? t(entry[1]) : row.role
			const detail = [...new Set(row.problems.map(({ problem }) => problem))]
				.map((problem) => t(problemCopy[problem] ?? problem))
				.join(t('、'))
			return detail ? t('{{role}}（{{detail}}）', { role: name, detail }) : name
		})
		.join(t('、'))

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
			{brokenRows.length > 0 && (
				<div data-testid="broken-roles-warning">
					<Banner kind="warning">
						{t(
							'{{count}} 个模型角色无法运行：{{roles}}。展开下方「细分生产角色」可查看每个角色的生效绑定。',
							{
								count: brokenRows.length,
								roles: brokenSummary,
							},
						)}
					</Banner>
				</div>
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
										{(slotProblems.get(slot)?.size ?? 0) > 0 && (
											<span className={styles.roleSub} data-tone="warning">
												<AlertTriangle
													size={12}
													strokeWidth={1.8}
													aria-hidden="true"
												/>{' '}
												{[...(slotProblems.get(slot) ?? [])]
													.map((problem) => t(problemCopy[problem] ?? problem))
													.join(t('、'))}
											</span>
										)}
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
							const currentBinding = config.production.roleModels[role]
							const currentValue = encodeRoleBinding(
								currentBinding,
								roleModelDefaults[role],
							)
							const effective = preflightByRole.get(role)
							const needsVision = Boolean(visionProductionRoles[role])
							const modelOptions = (needsVision ? visualOptions : textOptions)
								.filter((option) => option.value !== '')
								.map((option) => ({
									value: `ref:${option.value}`,
									label: option.label,
									group: option.group,
								}))
							const slotOptions = textSlotOrder.map((slot) => {
								const title = t(coreSlotLabels[slot])
								const bound = slotBoundName(slot)
								const base =
									slot === roleModelDefaults[role]
										? t('{{title}}（默认）', { title })
										: title
								return {
									value: `slot:${slot}`,
									label: bound ? `${base} · ${bound}` : base,
									group: t('核心角色'),
								}
							})
							return (
								<div className={styles.subRoleRow} key={role}>
									<div className={styles.subRoleMeta}>
										<strong>{t(name)}</strong>
										{effective && (
											<small className={styles.subRoleBinding}>
												{effective.source === 'provider' &&
												effective.provider &&
												effective.model
													? t('{{provider}} · {{model}}', {
															provider: effective.provider.name,
															model:
																effective.model.label?.trim() ||
																effective.model.id,
														})
													: effective.source === 'legacy' && effective.model
														? t('旧配置 · {{model}}', {
																model:
																	effective.model.label?.trim() ||
																	effective.model.id,
															})
														: t('未分配')}
												{effective.problems.length > 0 && (
													<>
														{' · '}
														<AlertTriangle
															size={12}
															strokeWidth={1.8}
															aria-hidden="true"
														/>{' '}
														{[
															...new Set(
																effective.problems.map(
																	({ problem }) => problem,
																),
															),
														]
															.map((problem) =>
																t(problemCopy[problem] ?? problem),
															)
															.join(t('、'))}
													</>
												)}
											</small>
										)}
									</div>
									<CompactSelect
										aria-label={t('{{name}}模型', { name: t(name) })}
										className={styles.subRoleSelect}
										value={currentValue}
										options={[...slotOptions, ...modelOptions]}
										disabled={busy}
										onChange={(encoded) => {
											const next = decodeRoleBinding(encoded)
											if (!next) return
											setBusy(true)
											void update({
												production: { roleModels: { [role]: next } },
											})
												.then(
													() => {
														refreshPreflight()
														toast(t('角色模型已更新'), Check)
													},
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
