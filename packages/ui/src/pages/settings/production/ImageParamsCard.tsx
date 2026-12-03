import type { ConfigUpdate, MaskedConfig } from '@novelive/creator/contract'
import {
	AlertTriangle,
	Check,
	ChevronDown,
	SlidersHorizontal,
} from 'lucide-react'
import { useEffect, useState } from 'react'
import { Button } from '../../../components/Button'
import { Collapse } from '../../../components/Collapse'
import { Field, Select, TextInput } from '../../../components/Form'
import { InfoTooltip } from '../../../components/InfoTooltip'
import { useToast } from '../../../components/Toast'
import { formatErrorText, humanizeError } from '../../../format/errors'
import { scoped } from '../../../i18n'
import styles from '../SettingsPage.module.css'

const t = scoped('settings')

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

export function ImageParamsCard({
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
					<fieldset className={styles.fields} disabled={saving}>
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
						<div className={styles.postProcess}>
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
						<div className={styles.paramActions}>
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
