import {
	type CommandOutput,
	commandError,
	type ProductionSnapshot,
} from '@novelive/creator/contract'
import { Check, Expand, TriangleAlert } from 'lucide-react'
import { useEffect, useState } from 'react'
import {
	Button,
	ConfirmDialog,
	IconButton,
	Modal,
	useToast,
} from '../../components'
import {
	type AssetLabelInfo,
	assetLabelInfoFromBible,
	formatAssetLabel,
} from '../../format/asset'
import { scoped } from '../../i18n'
import { useWorkProduction } from '../work/WorkProduction'
import styles from './Production.module.css'

const t = scoped('production')

type AttentionAsset = NonNullable<ProductionSnapshot['attention']>[number]

/** 资产种类的展示名：只有基准资产会进入需要处理。 */
function kindLabel(kind: AttentionAsset['kind']) {
	switch (kind) {
		case 'character':
			return t('角色立绘')
		case 'location':
			return t('场景背景')
		case 'cg':
			return t('插画')
	}
}
/**
 * 资产键的展示信息：bible 里的角色／场景名字；bible 读不到时逐段人性化。
 * 与过期图片抽屉同一个查找来源，区别只是这里随区块常开、不挂在抽屉开关上。
 */
function useAttentionLabelInfo(
	workId: string,
	volumeId: string | undefined,
	count: number,
): AssetLabelInfo | undefined {
	const [info, setInfo] = useState<AssetLabelInfo>()
	useEffect(() => {
		if (!volumeId || !count) return
		let active = true
		const request = window.novelive.call('bible.get', { workId, volumeId })
		void request.promise.then(
			(bible: CommandOutput<'bible.get'>) => {
				if (active) setInfo(assetLabelInfoFromBible(bible))
			},
			(error) => {
				// 卸载时取消请求是预期条件；其余错误沿浮空 promise 传播，
				// 由 shell 的 unhandledrejection 边界转成创作者可见的提示。
				if (commandError.check(error) && error.code === 'cancelled') return
				throw error
			},
		)
		return () => {
			active = false
			request.cancel()
		}
	}, [workId, volumeId, count])
	return info
}

function candidateLabel(index: number) {
	return t('候选 {{value}}', { value: index + 1 })
}

function CandidateThumb({
	candidate,
	index,
	name,
	busy,
	onPick,
	onZoom,
}: {
	candidate: AttentionAsset['candidates'][number]
	index: number
	name: string
	busy: boolean
	onPick(): void
	onZoom(): void
}) {
	const [broken, setBroken] = useState(false)
	return (
		<div className={styles.attentionCell}>
			<button
				type="button"
				className={styles.attentionCandidate}
				data-testid={`attention-candidate-${index}`}
				aria-label={t('选择候选 {{value}}', { value: index + 1 })}
				disabled={busy}
				onClick={onPick}
			>
				{broken ? (
					<span
						className={styles.attentionCandidateFallback}
						aria-hidden="true"
					/>
				) : (
					<img
						src={window.novelive.resourceUrl(candidate.cachePath)}
						alt={name}
						decoding="async"
						onError={() => setBroken(true)}
					/>
				)}
				<span className={styles.attentionCandidateBadge}>
					{index === 0
						? t('候选 {{value}} · 评分最高', { value: index + 1 })
						: candidateLabel(index)}
				</span>
			</button>
			<IconButton
				icon={Expand}
				label={t('放大预览 {{label}}', { label: candidateLabel(index) })}
				size={26}
				iconSize={13}
				className={styles.attentionZoom}
				disabled={busy || broken}
				onClick={onZoom}
			/>
		</div>
	)
}

/**
 * 「需要处理」区块：基准资产审核重试用尽后在这里列出全部候选（按评分从高到低），
 * 人工挑一张后依赖它的差分与章节发布继续。
 */
export function AttentionAssets() {
	const { snapshot, run, pending: actionPending, project } = useWorkProduction()
	const busy = actionPending('production.pickAssetCandidate')
	const toast = useToast()
	const { workId, attention } = snapshot
	const volumeId = project?.volumeId ?? snapshot.exportTarget?.volumeId
	const labelInfo = useAttentionLabelInfo(
		workId,
		volumeId,
		attention?.length ?? 0,
	)
	const [pending, setPending] = useState<{
		asset: AttentionAsset
		candidateId: string
		index: number
	} | null>(null)
	const [zoom, setZoom] = useState<{
		asset: AttentionAsset
		index: number
	} | null>(null)

	if (!attention?.length) return null

	const zoomCandidate = zoom ? zoom.asset.candidates[zoom.index] : undefined

	return (
		<section
			className={`${styles.panel} ${styles.panelBody}`}
			aria-labelledby="attention-assets-heading"
			data-testid="attention-assets"
		>
			<div className={styles.attentionHead}>
				<TriangleAlert
					size={15}
					strokeWidth={1.8}
					aria-hidden="true"
					className={styles.attentionIcon}
				/>
				<h2 className={styles.sectionLabel} id="attention-assets-heading">
					{t('出图需要处理')}
				</h2>
				<span className={styles.muted}>
					{t('{{count}} 张素材重试用尽，挑选一张后差分与章节继续', {
						count: attention.length,
					})}
				</span>
			</div>
			<ul
				className={styles.attentionList}
				aria-labelledby="attention-assets-heading"
			>
				{attention.map((asset) => (
					<li
						key={asset.assetId}
						className={styles.attentionItem}
						data-testid={`attention-asset-${asset.assetId}`}
					>
						<div className={styles.attentionMeta}>
							<span className={styles.staleName}>
								{formatAssetLabel(asset.assetId, labelInfo)}
							</span>
							<span className={styles.staleKind}>{kindLabel(asset.kind)}</span>
						</div>
						{asset.issue ? (
							<p className={styles.attentionIssue}>{asset.issue}</p>
						) : null}
						<div className={styles.attentionGrid}>
							{asset.candidates.map((candidate, index) => (
								<CandidateThumb
									key={candidate.id}
									candidate={candidate}
									index={index}
									name={formatAssetLabel(asset.assetId, labelInfo)}
									busy={busy}
									onPick={() =>
										setPending({ asset, candidateId: candidate.id, index })
									}
									onZoom={() => setZoom({ asset, index })}
								/>
							))}
						</div>
					</li>
				))}
			</ul>
			<ConfirmDialog
				open={pending !== null}
				title={t('确认挑选')}
				message={
					pending
						? t(
								'用「{{asset}}」的候选 {{value}} 作为正式素材？依赖它的差分图会接着出。',
								{
									asset: formatAssetLabel(pending.asset.assetId, labelInfo),
									value: pending.index + 1,
								},
							)
						: ''
				}
				confirmLabel={t('用这张')}
				busy={busy}
				onCancel={() => setPending(null)}
				onConfirm={() => {
					if (!pending) return
					const { asset, candidateId } = pending
					void run('production.pickAssetCandidate', {
						workId,
						assetId: asset.assetId,
						candidateId,
					}).then((done) => {
						if (done) {
							setPending(null)
							toast(t('已挑选，依赖的差分图会继续出'), Check)
						}
					})
				}}
			/>
			<Modal
				open={zoom !== null && zoomCandidate !== undefined}
				title={
					zoom
						? t('{{asset}} · 候选 {{value}}', {
								asset: formatAssetLabel(zoom.asset.assetId, labelInfo),
								value: zoom.index + 1,
							})
						: ''
				}
				onClose={() => setZoom(null)}
				width={720}
				footer={
					zoom ? (
						<Button
							variant="primary"
							icon={Check}
							disabled={busy}
							onClick={() => {
								const target = zoom.asset.candidates[zoom.index]
								setZoom(null)
								setPending({
									asset: zoom.asset,
									candidateId: target.id,
									index: zoom.index,
								})
							}}
						>
							{t('用这张')}
						</Button>
					) : undefined
				}
			>
				{zoom && zoomCandidate ? (
					<div className={styles.attentionPreview}>
						<img
							src={window.novelive.resourceUrl(zoomCandidate.cachePath)}
							alt={t('候选 {{value}}', { value: zoom.index + 1 })}
							decoding="async"
						/>
					</div>
				) : null}
			</Modal>
		</section>
	)
}
