import type { StyleDto, StyleReferenceDto } from '@novelive/creator/contract'
import { Check, X } from 'lucide-react'
import { useEffect, useMemo, useState } from 'react'
import { Button, SectionLabel, useToast } from '../../../components'
import { humanizeError } from '../../../format/errors'
import { scoped } from '../../../i18n'
import { useStyleImage } from '../api'
import { groupSamples, type SampleGroupKey, sampleGroupOrder } from './grouping'
import styles from './StyleDetailPage.module.css'

const t = scoped('styles')

const sampleGroupLabel = (key: SampleGroupKey) =>
	key === 'male'
		? t('男')
		: key === 'female'
			? t('女')
			: key === 'scene'
				? t('场景')
				: t('CG')

/**
 * 单张样本：点击整张图切换 保留/弃用。决策态全部在页面本地，
 * 「确认样本」一次提交 keep/discard 两组 refId——未点选的样本按
 * 默认保留计（样本生成出来就是候选，创作者明确点掉的才弃用）。
 */
function SampleCard({
	styleId,
	reference,
	discarded,
	onToggle,
}: {
	styleId: string
	reference: StyleReferenceDto
	discarded: boolean
	onToggle: () => void
}) {
	const url = useStyleImage(styleId, reference.file)
	return (
		<li
			className={styles.sampleCard}
			data-testid={`style-sample-${reference.id}`}
		>
			<button
				type="button"
				className={styles.sampleImageShell}
				data-discarded={discarded}
				data-kept={!discarded}
				aria-pressed={!discarded}
				aria-label={discarded ? t('点按恢复') : t('点按弃用')}
				onClick={onToggle}
			>
				{url ? (
					<img
						className={styles.sampleImage}
						src={url}
						alt=""
						decoding="async"
					/>
				) : null}
			</button>
			<span className={styles.sampleToggle}>
				{discarded ? (
					<>
						<X size={12} strokeWidth={1.8} aria-hidden="true" />
						{t('已弃用')}
					</>
				) : (
					<>
						<Check size={12} strokeWidth={1.8} aria-hidden="true" />
						{t('保留')}
					</>
				)}
			</span>
		</li>
	)
}

/**
 * 样本待确认区：只在存在 pending 样本时出现；按 男/女/场景/CG 分组，
 * 组内按发色深浅（slot 键）排。确认后样本区消失（references 重读，
 * pending 条目全部转为 confirmed/discarded）。
 */
export function SamplesSection({ style }: { style: StyleDto }) {
	const toast = useToast()
	const [discard, setDiscard] = useState<ReadonlySet<string>>(new Set())
	const [busy, setBusy] = useState(false)

	const pending = useMemo(
		() =>
			style.references.filter(
				(reference) =>
					reference.origin === 'sample' && reference.sampleStatus === 'pending',
			),
		[style],
	)
	// 新一轮样本进来时丢掉不在其中的弃用标记（重画/补跑后 refId 空间变了）。
	useEffect(() => {
		setDiscard((current) => {
			const ids = new Set(pending.map((reference) => reference.id))
			const next = new Set([...current].filter((id) => ids.has(id)))
			return next.size === current.size ? current : next
		})
	}, [pending])

	if (pending.length === 0) return null

	const groups = groupSamples(pending)

	const confirm = async () => {
		setBusy(true)
		try {
			const keep = pending
				.filter((reference) => !discard.has(reference.id))
				.map((reference) => reference.id)
			await window.novelive.call('styleLibrary.confirmSamples', {
				styleId: style.id,
				keep,
				discard: [...discard],
			}).promise
			setDiscard(new Set())
		} catch (failure) {
			toast(humanizeError(failure).message)
		} finally {
			setBusy(false)
		}
	}

	return (
		<section className={styles.section}>
			<SectionLabel>{t('样本待确认')}</SectionLabel>
			{sampleGroupOrder.map((groupKey) => {
				const list = groups.get(groupKey) ?? []
				if (list.length === 0) return null
				return (
					<div key={groupKey} className={styles.section}>
						<SectionLabel>{sampleGroupLabel(groupKey)}</SectionLabel>
						<ul className={styles.sampleGrid}>
							{list.map((reference) => (
								<SampleCard
									key={reference.id}
									styleId={style.id}
									reference={reference}
									discarded={discard.has(reference.id)}
									onToggle={() =>
										setDiscard((current) => {
											const next = new Set(current)
											if (next.has(reference.id)) next.delete(reference.id)
											else next.add(reference.id)
											return next
										})
									}
								/>
							))}
						</ul>
					</div>
				)
			})}
			<div className={styles.sampleFooter}>
				<Button
					variant="secondary"
					loading={busy}
					data-testid="style-sample-confirm"
					onClick={() => void confirm()}
				>
					{t('确认样本')}
				</Button>
				<span className={styles.sampleSummary}>
					{t('保留 {{keep}} 张 · 弃用 {{discard}} 张', {
						keep: pending.length - discard.size,
						discard: discard.size,
					})}
				</span>
			</div>
		</section>
	)
}
