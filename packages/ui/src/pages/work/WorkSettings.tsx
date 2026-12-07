import { type CommandOutput, commandError } from '@novelive/creator/contract'
import type { WorkSettings } from '@novelive/format/model'
import { effectiveMarkCss } from '@novelive/player'
import {
	Check,
	CircleAlert,
	ListPlus,
	Palette,
	Plus,
	RotateCcw,
	SlidersHorizontal,
	X,
} from 'lucide-react'
import { useEffect, useRef, useState } from 'react'
import { Button, IconButton } from '../../components/Button'
import { Chip } from '../../components/Card'
import { Banner, Drawer } from '../../components/Extended'
import { Details, ErrorNotice, LoadingState } from '../../components/Feedback'
import {
	CompactSelect,
	Textarea,
	TextInput,
	Toggle,
} from '../../components/Form'
import { InfoTooltip } from '../../components/InfoTooltip'
import { EmptyState } from '../../components/Page'
import { useToast } from '../../components/Toast'
import {
	formatErrorText,
	type HumanizedError,
	humanizeError,
} from '../../format/errors'
import { msg, scoped } from '../../i18n'
import local from './WorkPage.module.css'
import { useWorkProduction } from './WorkProduction'

const t = scoped('work')

type Snapshot = CommandOutput<'editor.snapshot'>

const adaptationOptions = [
	{ value: 'faithful', label: msg('忠实原文') },
	{ value: 'balanced', label: msg('平衡') },
	{ value: 'condensed', label: msg('精简') },
] as const

const densityOptions = [
	{ value: 'loose', label: msg('宽松') },
	{ value: 'standard', label: msg('标准') },
	{ value: 'aggressive', label: msg('密集') },
] as const

const resolutionOptions = [
	{ value: '2K', label: msg('2K（默认）') },
	{ value: '4K', label: msg('4K') },
] as const

const hexColor = /^#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{6}|[0-9a-fA-F]{8})$/

/** 设置字段编辑：对草稿整份应用一处改动，随后排队写回。 */
type SettingsEdit = (apply: (settings: WorkSettings) => void) => void

function SettingRow({
	label,
	hint,
	children,
}: {
	label: string
	/** 标签下的说明小字：只在开关后果从名字看不出来的行上使用。 */
	hint?: string
	children: React.ReactNode
}) {
	return (
		<div className={local.settingRow}>
			{hint ? (
				<span className={local.settingLabel}>
					{label}
					<span className={local.settingHint}>{hint}</span>
				</span>
			) : (
				<span>{label}</span>
			)}
			{children}
		</div>
	)
}

function MarkEntry({
	name,
	mark,
	onRemove,
	disabled,
}: {
	name: string
	mark: { css: string; perChar?: boolean }
	onRemove(): void
	disabled?: boolean
}) {
	const sampleRef = useRef<HTMLSpanElement>(null)
	const sampleCss = effectiveMarkCss(name, mark.css)
	useEffect(() => {
		if (sampleRef.current) sampleRef.current.style.cssText = sampleCss
	}, [sampleCss])
	return (
		<div className={`hover-row ${local.mark}`}>
			<div className={local.markHead}>
				<span className={local.markName}>{name}</span>
				{mark.perChar ? <Chip>{t('逐字')}</Chip> : null}
				<span className={`row-actions ${local.rowActions}`}>
					<IconButton
						icon={X}
						label={t('删除标记')}
						size={26}
						iconSize={13}
						disabled={disabled}
						onClick={onRemove}
					/>
				</span>
			</div>
			{mark.css ? (
				<>
					<p className={local.markSample}>
						{sampleCss ? (
							<span ref={sampleRef}>{t('示例文字')}</span>
						) : (
							<span className={local.settingValue}>{t('无可渲染样式')}</span>
						)}
					</p>
					<Details>
						<pre className={local.markCssDetail}>{mark.css}</pre>
					</Details>
				</>
			) : null}
		</div>
	)
}

type SavedState = {
	/** 最后一次成功写回的设置整份快照。 */
	saved: WorkSettings
}

/**
 * 设置面板的串行自动保存泵：字段改动先落在本地草稿态，随后整份写回；
 * 写回期间又有改动就再排一轮。修订冲突切到「已在别处修改」态，
 * 其余错误 toast 并保留草稿，下一个改动会重试。
 * 修订号与规则面板共用（两边写同一份 work.json）：任一方写回成功
 * 都翻新同一个 ref，避免互相顶出假冲突。
 *
 * 脏草稿按换代计数：每份脏草稿都是整份快照，较新的编辑必然涵盖
 * 较旧的全部改动。写回失败只允许恢复「正在写的就是当前脏草稿」
 * 的那一份——写回在途时又产生的新编辑（更新的代）绝不覆盖，
 * 否则重试会把用户在失败窗口里的改动静默写丢。
 */
function useSettingsSaver({
	workId,
	loaded,
	onConflict,
}: {
	workId: string
	loaded: Snapshot | undefined
	/** 修订冲突：`hadPendingEdits` 为 true 时存在没写回的未保存编辑。 */
	onConflict(hadPendingEdits: boolean): void
}) {
	const toast = useToast()
	const [draft, setDraft] = useState<WorkSettings | undefined>()
	const [saving, setSaving] = useState(false)
	const [restoringAccent, setRestoringAccent] = useState(false)
	const [savedVisible, setSavedVisible] = useState(false)
	const state = useRef<SavedState | undefined>(undefined)
	// 与规则面板共用的修订号载体：editor.saveRules 与 work.saveSettings
	// 写同一份设置文档，修订号是同一个内容哈希。
	const sharedRevision = useRef({ current: '' })
	const dirty = useRef<WorkSettings | undefined>(undefined)
	// 脏草稿的换代计数：edit 每次标脏都 +1。泵在取走一份草稿写回时
	// 记下它的代；写回失败只在「期间没有更新的编辑」时才恢复它。
	const generation = useRef(0)
	const pumping = useRef(false)
	const pumpPromise = useRef<Promise<void> | null>(null)
	const restorePromise = useRef<Promise<void> | null>(null)
	const saveTimer = useRef<number | null>(null)

	useEffect(() => {
		if (!loaded) return
		const settings = structuredClone(loaded.settings)
		state.current = { saved: settings }
		sharedRevision.current.current = loaded.settingsRevision
		dirty.current = undefined
		pumping.current = false
		setDraft(structuredClone(settings))
	}, [loaded])

	useEffect(
		() => () => {
			if (saveTimer.current) window.clearTimeout(saveTimer.current)
		},
		[],
	)

	const markSaved = () => {
		setSavedVisible(true)
		if (saveTimer.current) window.clearTimeout(saveTimer.current)
		saveTimer.current = window.setTimeout(() => setSavedVisible(false), 1800)
	}

	const runPump = async (retried = false) => {
		if (pumping.current) return
		pumping.current = true
		try {
			if (restorePromise.current) await restorePromise.current
			while (dirty.current) {
				const next = dirty.current
				const writing = generation.current
				dirty.current = undefined
				setSaving(true)
				try {
					const result = await window.novelive.call('work.saveSettings', {
						workId,
						revision: sharedRevision.current.current,
						settings: next,
					}).promise
					state.current = { saved: result.settings }
					sharedRevision.current.current = result.revision
					markSaved()
				} catch (error) {
					// 写回在途期间的更新的编辑（generation 已前进）涵盖这份
					// 草稿里的全部改动——无论是冲突处理还是失败恢复，都只
					// 允许动「正在写的仍是最新脏草稿」的情形，绝不覆盖它。
					const stillLatest = generation.current === writing
					if (commandError.check(error) && error.code === 'stale_revision') {
						// 冲突不丢草稿：恢复在写的这份（仅当没有更新的编辑），
						// 冲突横幅据此行数提示「未保存的改动」，创作者可选择
						// 继续编辑（覆盖别处）或放弃草稿重新载入。
						if (stillLatest) dirty.current = next
						onConflict(dirty.current !== undefined)
						return
					}
					// 其余失败：草稿重新标脏并安排一次自动重试（瞬时网络／
					// 创作端重连都会自愈）；再失败还会 toast，创作中的编辑不丢。
					if (stillLatest) dirty.current = next
					console.error('novelive: unable to save work settings', error)
					toast(
						`${t('设置保存失败，请重试。')} ${formatErrorText(humanizeError(error))}`,
						CircleAlert,
					)
					if (!retried) window.setTimeout(() => void pump(true), 2000)
					return
				} finally {
					setSaving(false)
				}
			}
		} finally {
			pumping.current = false
		}
	}

	const pump = (retried = false) => {
		if (pumping.current && pumpPromise.current) return pumpPromise.current
		const running = runPump(retried).finally(() => {
			if (pumpPromise.current === running) pumpPromise.current = null
		})
		pumpPromise.current = running
		return running
	}

	const edit: SettingsEdit = (apply) => {
		setDraft((current) => {
			if (!current) return current
			const next = structuredClone(current)
			apply(next)
			dirty.current = structuredClone(next)
			generation.current += 1
			void pump()
			return next
		})
	}

	const restoreAccent = async () => {
		if (restorePromise.current) return restorePromise.current
		const running = (async () => {
			setRestoringAccent(true)
			try {
				if (pumpPromise.current) await pumpPromise.current
				const result = await window.novelive.call('work.restoreDerivedAccent', {
					workId,
				}).promise
				state.current = { saved: structuredClone(result.settings) }
				sharedRevision.current.current = result.revision
				if (dirty.current) {
					if (result.settings.accent !== undefined)
						dirty.current.accent = result.settings.accent
					else delete dirty.current.accent
					if (result.settings.accentSource !== undefined)
						dirty.current.accentSource = result.settings.accentSource
					else delete dirty.current.accentSource
				}
				setDraft((current) => {
					if (!current) return current
					if (dirty.current) {
						const merged = structuredClone(current)
						if (result.settings.accent !== undefined)
							merged.accent = result.settings.accent
						else delete merged.accent
						if (result.settings.accentSource !== undefined)
							merged.accentSource = result.settings.accentSource
						else delete merged.accentSource
						return merged
					}
					return structuredClone(result.settings)
				})
				markSaved()
			} catch (error) {
				if (commandError.check(error) && error.code === 'stale_revision') {
					onConflict(dirty.current !== undefined)
					return
				}
				console.error('novelive: unable to restore derived accent', error)
				toast(
					`${t('恢复主色失败，请重试。')} ${formatErrorText(humanizeError(error))}`,
					CircleAlert,
				)
			} finally {
				setRestoringAccent(false)
			}
		})().finally(() => {
			if (restorePromise.current === running) restorePromise.current = null
		})
		restorePromise.current = running
		return running
	}
	/** 规则面板写回成功后同步最新修订号与设置快照，避免互相顶出冲突。 */
	const adoptRevision = (revision: string, settings: WorkSettings) => {
		if (!state.current) return
		state.current = { saved: structuredClone(settings) }
		sharedRevision.current.current = revision
		// 规则由规则面板独占：设置草稿（含排队中的脏草稿）永远跟随最新
		// 规则，否则下一次整份写回会把新规则覆盖回去。
		if (dirty.current) {
			dirty.current.rules = [...settings.rules]
			dirty.current.chapterRules = structuredClone(settings.chapterRules)
		}
		setDraft((current) => {
			// 没有未保存草稿时跟随最新设置；有草稿时保留创作中的编辑，
			// 只把规则字段并进草稿。
			if (!current) return current
			if (dirty.current) {
				const merged = structuredClone(current)
				merged.rules = [...settings.rules]
				merged.chapterRules = structuredClone(settings.chapterRules)
				return merged
			}
			return structuredClone(settings)
		})
	}
	/**
	 * 「保留改动，继续编辑」的冲突消解：拉取别处修改后的最新快照，
	 * 以它为基线、用仍在手里的未保存草稿整份覆盖（规则字段除外——
	 * 规则面板独占，别处改的规则跟随新基线，不被草稿覆盖回去），
	 * 再以最新修订号立即写回。成功即真正兑现「覆盖别处的修改」；
	 * 期间别处又写就重新冲突，创作者再次选择——绝不静默丢稿。
	 */
	const resolveKeep = async (chapterId: string) => {
		const request = window.novelive.call('editor.snapshot', {
			workId,
			chapterId,
		})
		try {
			const latest = await request.promise
			const base = structuredClone(latest.settings)
			const pending = dirty.current
			if (pending) {
				const merged = structuredClone(pending)
				merged.rules = [...base.rules]
				merged.chapterRules = structuredClone(base.chapterRules)
				dirty.current = merged
				generation.current += 1
				setDraft(structuredClone(merged))
			} else {
				// 冲突来自规则面板：没有设置侧的未保存草稿，直接采纳最新快照。
				setDraft(structuredClone(base))
			}
			state.current = { saved: base }
			sharedRevision.current.current = latest.settingsRevision
			void pump()
		} catch (error) {
			console.error('novelive: unable to reload work settings', error)
			toast(
				`${t('设置保存失败，请重试。')} ${formatErrorText(humanizeError(error))}`,
				CircleAlert,
			)
		}
	}

	return {
		draft,
		edit,
		saving,
		restoringAccent,
		savedVisible,
		restoreAccent,
		adoptRevision,
		resolveKeep,
		sharedRevision: sharedRevision.current,
		// 规则写回成功后组合同步快照用：规则面板只在设置载入完成后
		// 渲染，此刻 state 与 loaded 都已就位，结尾的 fallback 只是类型闭合。
		savedSettings: () =>
			structuredClone(
				state.current?.saved ?? loaded?.settings ?? ({} as WorkSettings),
			),
	}
}

function SettingsPanels({
	draft,
	edit,
	presets,
	disabled,
	hasMainVisual,
	restoringAccent,
	onRestoreAccent,
}: {
	draft: WorkSettings
	edit: SettingsEdit
	presets: { id: string; name: string }[]
	disabled?: boolean
	hasMainVisual: boolean
	restoringAccent: boolean
	onRestoreAccent(): void
}) {
	const toast = useToast()
	const [accentDraft, setAccentDraft] = useState(draft.accent ?? '')
	const [accentInvalid, setAccentInvalid] = useState(false)
	const [markName, setMarkName] = useState('')
	const [markCss, setMarkCss] = useState('')
	const [markPerChar, setMarkPerChar] = useState(false)
	const marks = Object.entries(draft.customMarks)

	useEffect(() => {
		setAccentDraft(draft.accent ?? '')
		setAccentInvalid(false)
	}, [draft.accent])

	const commitAccent = () => {
		const value = accentDraft.trim()
		if (!value) {
			setAccentInvalid(false)
			if (draft.accent !== undefined || draft.accentSource !== undefined)
				edit((settings) => {
					delete settings.accent
					delete settings.accentSource
				})
			return
		}
		if (!hexColor.test(value)) {
			setAccentInvalid(true)
			toast(t('主色需要是 # 开头的十六进制颜色。'), CircleAlert)
			return
		}
		setAccentInvalid(false)
		if (value !== draft.accent)
			edit((settings) => {
				settings.accent = value
				settings.accentSource = 'manual'
			})
	}

	const accentSourceKind =
		draft.accentSource === 'main-visual'
			? 'main-visual'
			: draft.accentSource === 'manual' || draft.accent
				? 'manual'
				: 'unset'
	const canRestoreAccent =
		!disabled &&
		!restoringAccent &&
		hasMainVisual &&
		accentSourceKind !== 'main-visual'

	const addMark = () => {
		const name = markName.trim()
		const css = markCss.trim()
		if (!name || !css) return
		if (Object.hasOwn(draft.customMarks, name)) {
			toast(t('已存在同名标记。'), CircleAlert)
			return
		}
		setMarkName('')
		setMarkCss('')
		setMarkPerChar(false)
		edit((settings) => {
			settings.customMarks = {
				...settings.customMarks,
				[name]: { css, perChar: markPerChar },
			}
		})
	}

	return (
		<>
			<div className={`glass-panel ${local.settingsPanel}`}>
				<span className={`label-caps label-caps-zh ${local.settingsGroup}`}>
					{t('改编')}
				</span>
				<SettingRow label={t('改编强度')}>
					<CompactSelect
						value={draft.adaptation}
						onChange={(adaptation) =>
							edit((settings) => {
								settings.adaptation = adaptation
							})
						}
						options={adaptationOptions.map(({ value, label }) => ({
							value,
							label: t(label),
						}))}
						disabled={disabled}
						aria-label={t('改编强度')}
					/>
				</SettingRow>
				<SettingRow label={t('演出密度')}>
					<CompactSelect
						value={draft.stagingDensity}
						onChange={(stagingDensity) =>
							edit((settings) => {
								settings.stagingDensity = stagingDensity
							})
						}
						options={densityOptions.map(({ value, label }) => ({
							value,
							label: t(label),
						}))}
						disabled={disabled}
						aria-label={t('演出密度')}
					/>
				</SettingRow>
				<div>
					<SettingRow label={t('改编要求')}>
						<span />
					</SettingRow>
					<Textarea
						value={draft.requirements}
						onChange={(requirements) =>
							edit((settings) => {
								settings.requirements = requirements
							})
						}
						placeholder={t('无')}
						rows={3}
						disabled={disabled}
						aria-label={t('改编要求')}
					/>
				</div>
				<SettingRow label={t('写手预设')}>
					<CompactSelect
						value={draft.writerPresetId ?? ''}
						onChange={(value) =>
							edit((settings) => {
								if (value) settings.writerPresetId = value
								else delete settings.writerPresetId
							})
						}
						options={[
							{ value: '', label: t('默认预设') },
							...presets.map(({ id, name }) => ({ value: id, label: name })),
						]}
						disabled={disabled}
						aria-label={t('写手预设')}
					/>
				</SettingRow>
				<SettingRow label={t('忠实度检查')}>
					<Toggle
						on={draft.fidelityReview}
						onChange={(on) =>
							edit((settings) => {
								settings.fidelityReview = on
							})
						}
						disabled={disabled}
						aria-label={t('忠实度检查')}
					/>
				</SettingRow>
				<SettingRow label={t('文风审稿')}>
					<Toggle
						on={draft.styleReview}
						onChange={(on) =>
							edit((settings) => {
								settings.styleReview = on
							})
						}
						disabled={disabled}
						aria-label={t('文风审稿')}
					/>
				</SettingRow>
			</div>
			<div className={`glass-panel ${local.settingsPanel}`}>
				<span className={`label-caps label-caps-zh ${local.settingsGroup}`}>
					{t('出图')}
				</span>
				<SettingRow
					label={t('自动定稿')}
					hint={t('候选画完后自动定稿并开工，不用逐张确认。')}
				>
					<Toggle
						on={draft.autoFinalize}
						onChange={(on) =>
							edit((settings) => {
								settings.autoFinalize = on
							})
						}
						disabled={disabled}
						aria-label={t('自动定稿')}
					/>
				</SettingRow>
				<SettingRow
					label={t('第一章做完后停下')}
					hint={t('关闭后第一章发布，后续章节不停直接继续做。')}
				>
					<Toggle
						on={draft.confirmFirstChapter}
						onChange={(on) =>
							edit((settings) => {
								settings.confirmFirstChapter = on
							})
						}
						disabled={disabled}
						aria-label={t('第一章做完后停下')}
					/>
				</SettingRow>
				<SettingRow label={t('输出分辨率')}>
					<CompactSelect
						value={draft.outputResolution}
						onChange={(outputResolution) =>
							edit((settings) => {
								settings.outputResolution = outputResolution
							})
						}
						options={resolutionOptions.map(({ value, label }) => ({
							value,
							label: t(label),
						}))}
						disabled={disabled}
						aria-label={t('输出分辨率')}
					/>
				</SettingRow>
			</div>
			<div className={`glass-panel ${local.settingsPanel}`}>
				<span className={`label-caps label-caps-zh ${local.settingsGroup}`}>
					{t('播放器')}
				</span>
				<div>
					<SettingRow label={t('作品主色')}>
						<span className={local.settingChips}>
							{draft.accent && hexColor.test(draft.accent) ? (
								<span
									className={local.accentSwatch}
									style={{ background: draft.accent }}
								/>
							) : null}
							<TextInput
								value={accentDraft}
								onChange={setAccentDraft}
								onBlur={commitAccent}
								onKeyDown={(event) => {
									if (
										event.key === 'Enter' &&
										event.target === event.currentTarget
									)
										commitAccent()
								}}
								placeholder={t('未设置')}
								disabled={disabled}
								aria-label={t('作品主色')}
								aria-invalid={accentInvalid}
								className={local.accentInput}
							/>
						</span>
					</SettingRow>
					<div className={local.accentMeta}>
						<span
							className={local.accentSource}
							data-testid="accent-source"
							data-accent-source={accentSourceKind}
						>
							{accentSourceKind === 'main-visual' ? (
								<>
									<Palette size={13} strokeWidth={1.8} aria-hidden="true" />
									{t('来自主视觉')}
								</>
							) : accentSourceKind === 'manual' ? (
								<>
									<SlidersHorizontal
										size={13}
										strokeWidth={1.8}
										aria-hidden="true"
									/>
									{t('手动设置')}
								</>
							) : (
								t('未设置')
							)}
						</span>
						<Button
							size="sm"
							variant="secondary"
							icon={RotateCcw}
							loading={restoringAccent}
							disabled={!canRestoreAccent}
							onClick={() => {
								setAccentInvalid(false)
								setAccentDraft(draft.accent ?? '')
								onRestoreAccent()
							}}
							data-testid="restore-derived-accent"
						>
							{t('恢复为主视觉取色')}
						</Button>
					</div>
				</div>
				<div>
					<SettingRow label={t('自定义标记')}>
						<span className={local.settingValue}>
							{marks.length
								? t('{{count}} 个', { count: marks.length })
								: t('无')}
						</span>
					</SettingRow>
					{marks.map(([name, mark]) => (
						<MarkEntry
							key={name}
							name={name}
							mark={mark}
							disabled={disabled}
							onRemove={() =>
								edit((settings) => {
									const customMarks = { ...settings.customMarks }
									delete customMarks[name]
									settings.customMarks = customMarks
								})
							}
						/>
					))}
					<div className={local.markForm}>
						<TextInput
							value={markName}
							onChange={setMarkName}
							placeholder={t('标记名')}
							disabled={disabled}
							aria-label={t('标记名')}
						/>
						<TextInput
							value={markCss}
							onChange={setMarkCss}
							placeholder={t('标记样式（CSS）')}
							disabled={disabled}
							aria-label={t('标记样式（CSS）')}
							onKeyDown={(event) => {
								if (
									event.key === 'Enter' &&
									event.target === event.currentTarget
								)
									addMark()
							}}
						/>
						<span className={local.markFormActions}>
							<Toggle
								on={markPerChar}
								onChange={setMarkPerChar}
								disabled={disabled}
								aria-label={t('逐字')}
								title={t('逐字')}
							/>
							<IconButton
								icon={Plus}
								label={t('添加标记')}
								onClick={addMark}
								disabled={disabled || !markName.trim() || !markCss.trim()}
							/>
						</span>
					</div>
				</div>
			</div>
		</>
	)
}

function RulesPanel({
	workId,
	loaded,
	disabled,
	revision,
	currentSettings,
	onSaved,
	onConflict,
}: {
	workId: string
	loaded: Snapshot
	disabled?: boolean
	/** 与设置面板共用的修订号载体：任一面写回成功都要翻新。 */
	revision: { current: string }
	/** 此刻最新的已存设置整份，用于写回成功后组合同步快照。 */
	currentSettings(): WorkSettings
	onSaved(revision: string, settings: WorkSettings): void
	onConflict(): void
}) {
	const toast = useToast()
	const [rules, setRules] = useState<string[]>(() => [...loaded.settings.rules])
	const [draftRule, setDraftRule] = useState('')
	const saved = useRef<string[]>([...loaded.settings.rules])
	const queue = useRef<Promise<void>>(Promise.resolve())

	useEffect(() => {
		setRules([...loaded.settings.rules])
		saved.current = [...loaded.settings.rules]
	}, [loaded])

	const persist = (next: string[]) => {
		const previous = [...saved.current]
		setRules(next)
		saved.current = next
		queue.current = queue.current.then(async () => {
			try {
				const result = await window.novelive.call('editor.saveRules', {
					workId,
					expectedRevision: revision.current,
					target: { scope: 'work' },
					previous,
					next,
				}).promise
				revision.current = result.revision
				saved.current = [...result.rules]
				setRules((current) =>
					JSON.stringify(current) === JSON.stringify(next)
						? [...result.rules]
						: current,
				)
				// 规则写回翻动整份设置的修订号；同步给设置面板——两个面板
				// 共用同一份 work.json，不会互相顶出「已在别处修改」。
				onSaved(result.revision, {
					...currentSettings(),
					rules: [...result.rules],
				})
			} catch (error) {
				if (commandError.check(error) && error.code === 'stale_revision') {
					onConflict()
					return
				}
				console.error('novelive: unable to save work rules', error)
				setRules(previous)
				saved.current = previous
				toast(
					`${t('规则保存失败，请重试。')} ${formatErrorText(humanizeError(error))}`,
					CircleAlert,
				)
			}
		})
	}

	const add = () => {
		const text = draftRule.trim()
		if (!text) return
		setDraftRule('')
		persist([...rules, text])
	}

	return (
		<div className={`glass-panel ${local.settingsPanel}`}>
			<span className={`label-caps label-caps-zh ${local.settingsGroup}`}>
				{t('本作品规则')}
			</span>
			<div>
				{rules.map((rule, index) => (
					<div
						// Rules are prose entries; duplicates keep their own position.
						// biome-ignore lint/suspicious/noArrayIndexKey: positional list edited as a whole
						key={index}
						className={`hover-row ${local.rule}`}
					>
						<span>{rule}</span>
						<span className={`row-actions ${local.rowActions}`}>
							<IconButton
								icon={X}
								label={t('删除规则')}
								size={26}
								iconSize={13}
								disabled={disabled}
								onClick={() => persist(rules.filter((_, i) => i !== index))}
							/>
						</span>
					</div>
				))}
				{rules.length === 0 && (
					<EmptyState icon={ListPlus} text={t('暂无规则')} />
				)}
				<div className={local.ruleForm}>
					<TextInput
						value={draftRule}
						onChange={setDraftRule}
						placeholder={t('加一条规则')}
						aria-label={t('加一条规则')}
						disabled={disabled}
						onKeyDown={(event) => {
							if (event.key === 'Enter' && event.target === event.currentTarget)
								add()
						}}
					/>
					<IconButton
						icon={Plus}
						label={t('添加规则')}
						onClick={add}
						disabled={disabled || !draftRule.trim()}
					/>
				</div>
			</div>
		</div>
	)
}

/**
 * 作品设置抽屉：work.json 里的作品设置全部可改（PRD-7）。
 * 字段编辑经 `work.saveSettings` 整份乐观写回，本作品规则走
 * `editor.saveRules`；两者共用同一修订号，任一面在别处翻动修订号
 * （编辑器、Agent、另一窗口）都会切到「已在别处修改——重新载入」。
 */
export function WorkSettingsDrawer({
	open,
	onClose,
}: {
	open: boolean
	onClose(): void
}) {
	const { snapshot } = useWorkProduction()
	const { workId, chapters } = snapshot
	const chapterId = chapters[0]?.chapterId
	const [loaded, setLoaded] = useState<Snapshot>()
	const [error, setError] = useState<HumanizedError>()
	// 修订冲突：pump 与规则面板都只翻转 conflicted；hasPendingEdits
	// 由 pump 在冲突时按脏草稿实况上报——横幅据此警示未保存改动，
	// 并提供「保留改动，继续编辑」与「放弃改动，重新载入」两条路。
	const [conflict, setConflict] = useState<{
		conflicted: boolean
		hasPendingEdits: boolean
	}>({ conflicted: false, hasPendingEdits: false })
	const [presets, setPresets] = useState<{ id: string; name: string }[]>([])
	const [reload, setReload] = useState(0)

	useEffect(() => {
		void reload
		if (!open || !chapterId) return
		let active = true
		setLoaded(undefined)
		setError(undefined)
		setConflict({ conflicted: false, hasPendingEdits: false })
		const request = window.novelive.call('editor.snapshot', {
			workId,
			chapterId,
		})
		request.promise.then(
			(result) => {
				if (active) setLoaded(result)
			},
			(cause: unknown) => {
				if (!active) return
				setError({
					...humanizeError(cause),
					message: t('无法读取作品设置，请重试。'),
				})
			},
		)
		return () => {
			active = false
			request.cancel()
		}
	}, [open, workId, chapterId, reload])

	useEffect(() => {
		if (!open) return
		let active = true
		void window.novelive.call('config.get', {}).promise.then((config) => {
			if (!active || 'configError' in config) return
			setPresets(
				config.production.writer.presets.map(({ id, name }) => ({ id, name })),
			)
		})
		return () => {
			active = false
		}
	}, [open])

	const saver = useSettingsSaver({
		workId,
		loaded,
		onConflict: (hasPendingEdits) =>
			setConflict({ conflicted: true, hasPendingEdits }),
	})

	return (
		<Drawer open={open} title={t('作品设置')} onClose={onClose} width={520}>
			{!chapterId ? (
				<EmptyState icon={ListPlus} text={t('暂无章节，无法读取作品设置。')} />
			) : error ? (
				<ErrorNotice
					error={error}
					onRetry={() => setReload((n) => n + 1)}
					retryLabel={t('重新读取')}
				/>
			) : !loaded || !saver.draft ? (
				<LoadingState text={t('正在读取作品设置…')} />
			) : (
				<>
					{conflict.conflicted ? (
						<Banner
							kind="warning"
							action={
								<span className={local.conflictActions}>
									{conflict.hasPendingEdits ? (
										<Button
											size="sm"
											icon={Check}
											onClick={() => {
												setConflict((current) => ({
													...current,
													conflicted: false,
												}))
												// 以最新快照重设基线并立即写回未保存草稿，
												// 兑现「覆盖别处的修改」（见 resolveKeep）。
												if (chapterId) void saver.resolveKeep(chapterId)
											}}
										>
											{t('保留改动，继续编辑')}
										</Button>
									) : null}
									<Button
										size="sm"
										icon={RotateCcw}
										onClick={() => setReload((n) => n + 1)}
									>
										{conflict.hasPendingEdits
											? t('放弃改动，重新载入')
											: t('重新载入')}
									</Button>
								</span>
							}
						>
							{conflict.hasPendingEdits
								? t(
										'作品设置已在别处修改。你有未保存的改动：继续编辑将覆盖别处的修改，重新载入则会放弃这些改动。',
									)
								: t('作品设置已在别处修改。')}
						</Banner>
					) : (
						<div className={local.savedRow}>
							<span className={local.effectNote}>
								{t('改动对还没开始的任务生效')}
								<InfoTooltip
									label={t('作品设置生效时机')}
									text={t(
										'改编强度、演出密度、审稿开关等设置只影响还没开始的制作任务；进行中的任务按改之前的设置跑完。',
									)}
								/>
							</span>
							<span
								className={local.savedBadge}
								data-visible={saver.savedVisible || saver.saving}
							>
								<Check size={12} strokeWidth={1.8} aria-hidden="true" />
								{saver.saving ? t('正在保存…') : t('已自动保存')}
							</span>
						</div>
					)}
					<SettingsPanels
						draft={saver.draft}
						edit={saver.edit}
						presets={presets}
						disabled={conflict.conflicted}
						hasMainVisual={Boolean(snapshot.visual?.mainVisual)}
						restoringAccent={saver.restoringAccent}
						onRestoreAccent={() => void saver.restoreAccent()}
					/>
					<RulesPanel
						workId={workId}
						loaded={loaded}
						disabled={conflict.conflicted}
						revision={saver.sharedRevision}
						currentSettings={saver.savedSettings}
						onConflict={() =>
							setConflict((current) => ({ ...current, conflicted: true }))
						}
						onSaved={(revision, settings) =>
							saver.adoptRevision(revision, settings)
						}
					/>
				</>
			)}
		</Drawer>
	)
}
