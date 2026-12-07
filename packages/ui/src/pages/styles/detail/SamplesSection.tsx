import type { StyleDto, StyleReferenceDto } from '@novelive/creator/contract'
import { Check, Expand, X } from 'lucide-react'
import { useEffect, useMemo, useState } from 'react'
import {
	Button,
	Chip,
	IconButton,
	Modal,
	SectionLabel,
	useToast,
} from '../../../components'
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

function sampleSourceLabel(
	source: StyleReferenceDto['sampleSource'],
): string | undefined {
	if (source === 'original') return t('原图')
	if (source === 'converted') return t('转换')
	if (source === 'fill') return t('补画')
	return undefined
}

type SourceOriginal = {
	reference: StyleReferenceDto
	index: number
}

function SourceThumb({ styleId, file }: { styleId: string; file: string }) {
	const url = useStyleImage(styleId, file)
	if (!url) return null
	return (
		<img
			className={styles.sampleSourceThumb}
			src={url}
			alt=""
			decoding="async"
		/>
	)
}

function SampleSourceMeta({
	styleId,
	reference,
	sourceOriginal,
}: {
	styleId: string
	reference: StyleReferenceDto
	sourceOriginal: SourceOriginal | undefined
}) {
	const label = sampleSourceLabel(reference.sampleSource)
	const showOrigin =
		(reference.sampleSource === 'original' ||
			reference.sampleSource === 'converted') &&
		sourceOriginal !== undefined
	if (!label && !showOrigin) return null
	return (
		<div
			className={styles.sampleSourceRow}
			data-testid={`style-sample-source-${reference.id}`}
		>
			{label ? <Chip>{label}</Chip> : null}
			{showOrigin ? (
				<span className={styles.sampleSourceOrigin}>
					<SourceThumb styleId={styleId} file={sourceOriginal.reference.file} />
					<span>
						{t('来自参考图 {{index}}', { index: sourceOriginal.index })}
					</span>
				</span>
			) : null}
		</div>
	)
}

/**
 * 单张样本：点击整张图切换 保留/弃用（pending 态）或只读展示（confirmed 态）。
 * 决策态全部在页面本地，「确认样本」一次提交 keep/discard 两组 refId——
 * 未点选的样本按默认保留计。
 */
function SamplePreviewImage({
	styleId,
	file,
	alt,
}: {
	styleId: string
	file: string
	alt: string
}) {
	const url = useStyleImage(styleId, file)
	if (!url) return null
	return <img src={url} alt={alt} decoding="async" />
}

function SampleCard({
	styleId,
	reference,
	sourceOriginal,
	interactive,
	discarded,
	onToggle,
	onPreview,
}: {
	styleId: string
	reference: StyleReferenceDto
	sourceOriginal: SourceOriginal | undefined
	interactive: boolean
	discarded: boolean
	onToggle?: () => void
	onPreview: (reference: StyleReferenceDto) => void
}) {
	const url = useStyleImage(styleId, reference.file)
	return (
		<li
			className={styles.sampleCard}
			data-testid={`style-sample-${reference.id}`}
		>
			<div className={styles.sampleMedia}>
				{interactive ? (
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
				) : (
					<button
						type="button"
						className={styles.sampleImageShell}
						data-kept="true"
						data-preview="true"
						aria-label={t('放大预览')}
						onClick={() => onPreview(reference)}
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
				)}
				{url ? (
					<IconButton
						icon={Expand}
						label={t('放大预览')}
						size={26}
						iconSize={13}
						className={styles.zoomButton}
						data-testid={`style-sample-zoom-${reference.id}`}
						onClick={() => onPreview(reference)}
					/>
				) : null}
			</div>
			<SampleSourceMeta
				styleId={styleId}
				reference={reference}
				sourceOriginal={sourceOriginal}
			/>
			{interactive ? (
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
			) : null}
		</li>
	)
}

/**
 * 样本区：待确认样本可点击切换保留/弃用并一次提交「确认样本」；
 * 全部确认后展示已确认样本列表（含来源标记与原图缩略），全部弃用则
 * 回到待重跑状态，由页头「继续分析」重画样本。
 */
export function SamplesSection({ style }: { style: StyleDto }) {
	const toast = useToast()
	const [discard, setDiscard] = useState<ReadonlySet<string>>(new Set())
	const [busy, setBusy] = useState(false)
	const [preview, setPreview] = useState<StyleReferenceDto | null>(null)

	const originalById = useMemo(() => {
		const map = new Map<string, SourceOriginal>()
		let index = 0
		for (const reference of style.references) {
			if (reference.origin !== 'original') continue
			index += 1
			map.set(reference.id, { reference, index })
		}
		return map
	}, [style.references])

	const pending = useMemo(
		() =>
			style.references.filter(
				(reference) =>
					reference.origin === 'sample' && reference.sampleStatus === 'pending',
			),
		[style.references],
	)
	const confirmed = useMemo(
		() =>
			style.references.filter(
				(reference) =>
					reference.origin === 'sample' &&
					reference.sampleStatus === 'confirmed',
			),
		[style.references],
	)

	// 新一轮样本进来时丢掉不在其中的弃用标记（重画/补跑后 refId 空间变了）。
	useEffect(() => {
		setDiscard((current) => {
			const ids = new Set(pending.map((reference) => reference.id))
			const next = new Set([...current].filter((id) => ids.has(id)))
			return next.size === current.size ? current : next
		})
	}, [pending])

	if (pending.length === 0 && confirmed.length === 0) return null

	const isPendingView = pending.length > 0
	const list = isPendingView ? pending : confirmed
	const groups = groupSamples(list)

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
		<section className={styles.section} data-testid="style-samples-section">
			<SectionLabel>
				{isPendingView ? t('样本待确认') : t('已确认样本')}
			</SectionLabel>
			{sampleGroupOrder.map((groupKey) => {
				const groupList = groups.get(groupKey) ?? []
				if (groupList.length === 0) return null
				return (
					<div key={groupKey} className={styles.section}>
						<SectionLabel>{sampleGroupLabel(groupKey)}</SectionLabel>
						<ul className={styles.sampleGrid}>
							{groupList.map((reference) => (
								<SampleCard
									key={reference.id}
									styleId={style.id}
									reference={reference}
									sourceOriginal={
										reference.sourceReferenceId
											? originalById.get(reference.sourceReferenceId)
											: undefined
									}
									interactive={isPendingView}
									discarded={discard.has(reference.id)}
									onPreview={setPreview}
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
			{isPendingView ? (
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
			) : null}
			<Modal
				open={preview !== null}
				title={
					(preview ? sampleSourceLabel(preview.sampleSource) : undefined) ??
					t('放大预览')
				}
				onClose={() => setPreview(null)}
				width={760}
				footer={
					<Button variant="ghost" onClick={() => setPreview(null)}>
						{t('关闭')}
					</Button>
				}
			>
				{preview ? (
					<div
						className={styles.imagePreview}
						data-testid="style-sample-preview"
					>
						<SamplePreviewImage
							styleId={style.id}
							file={preview.file}
							alt={sampleSourceLabel(preview.sampleSource) ?? t('放大预览')}
						/>
					</div>
				) : null}
			</Modal>
		</section>
	)
}
