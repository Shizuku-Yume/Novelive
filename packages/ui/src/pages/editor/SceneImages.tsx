import type { CommandOutput } from '@novelive/creator/contract'
import { Image as ImageIcon, RefreshCw, User } from 'lucide-react'
import { useEffect } from 'react'
import { Spinner } from '../../components/Button'
import { Dropdown } from '../../components/Dropdown'
import {
	type RegenerateTarget,
	useRegenerate,
} from '../../components/regenerate/useRegenerate'
import { type AssetLabelInfo, formatAssetLabel } from '../../format/asset'
import { scoped } from '../../i18n'

const t = scoped('editor')

type AssetEntry = CommandOutput<'editor.open'>['registry']['entries'][number]

export interface SceneImagesProps {
	workId: string
	assets: readonly AssetEntry[]
	activeBackgroundId?: string
	activePortraitId?: string
	assetInfo: AssetLabelInfo
	disabled: boolean
	run(action: () => Promise<void>): Promise<void>
	onApplied(assetId: string): Promise<void>
	onRegeneratingChange?(target: 'bg' | 'portrait' | null): void
}

type ImageKind = 'bg' | 'portrait'

function isBackgroundLike(asset: AssetEntry) {
	return (
		asset.type === 'cg' ||
		asset.type === 'location' ||
		(asset.type !== 'character' && asset.type !== 'expression')
	)
}

function isPortraitLike(asset: AssetEntry) {
	return asset.type === 'character' || asset.type === 'expression'
}

/**
 * 场景图片重绘入口（ED-9）：背景与立绘共用一个 regenerate 流程
 * （出一张直接替换 / 多出几张再挑 / 带要求重绘），取消与进度由
 * useRegenerate 提供；未挑选的候选集留在待处理库而不是被丢弃。
 */
export function SceneImages({
	workId,
	assets,
	activeBackgroundId,
	activePortraitId,
	assetInfo,
	disabled,
	onApplied,
	onRegeneratingChange,
}: SceneImagesProps) {
	const flow = useRegenerate({
		workId,
		onApplied: async (assetId) => {
			await onApplied(assetId)
		},
	})

	// 运行状态上报给舞台：重绘中的背景/立绘在台上显示生成中视觉。
	const runningKind: ImageKind | null = flow.running
		? flow.running.target.kind === 'bg'
			? 'bg'
			: 'portrait'
		: null
	useEffect(() => {
		onRegeneratingChange?.(runningKind)
	}, [runningKind, onRegeneratingChange])

	if (assets.length === 0) return null

	const bgAsset =
		assets.find((asset) => asset.id === activeBackgroundId) ??
		assets.find(isBackgroundLike)
	const portraitAsset =
		assets.find((asset) => asset.id === activePortraitId) ??
		assets.find(isPortraitLike)
	const bgLabelText = bgAsset ? formatAssetLabel(bgAsset.id, assetInfo) : ''
	const portraitLabelText = portraitAsset
		? formatAssetLabel(portraitAsset.id, assetInfo)
		: ''

	const targetFor = (asset: AssetEntry, kind: ImageKind): RegenerateTarget => ({
		assetId: asset.id,
		label:
			kind === 'bg'
				? t('背景 · {{name}}', { name: formatAssetLabel(asset.id, assetInfo) })
				: t('立绘 · {{name}}', {
						name: formatAssetLabel(asset.id, assetInfo),
					}),
		kind,
	})

	const renderTrigger = (kind: ImageKind) => (
		<span className="editor-stage-footer-trigger">
			{runningKind === kind ? (
				<Spinner size={13} />
			) : (
				<RefreshCw size={13} strokeWidth={1.8} aria-hidden="true" />
			)}
			{t('重新生成')}
		</span>
	)

	return (
		<section className="editor-stage-footer" aria-label={t('场景图片')}>
			{bgAsset && (
				<span className="editor-stage-footer-item">
					<ImageIcon size={15} strokeWidth={1.8} aria-hidden="true" />
					<span className="editor-stage-footer-label">
						{t('背景 · {{name}}', { name: bgLabelText })}
					</span>
					<Dropdown
						label={t('重新生成背景')}
						className="editor-stage-footer-btn"
						trigger={renderTrigger('bg')}
						items={flow.menuItems(targetFor(bgAsset, 'bg'), disabled)}
					/>
				</span>
			)}
			{portraitAsset && (
				<span className="editor-stage-footer-item">
					<User size={15} strokeWidth={1.8} aria-hidden="true" />
					<span className="editor-stage-footer-label">
						{t('立绘 · {{name}}', { name: portraitLabelText })}
					</span>
					<Dropdown
						label={t('重新生成立绘')}
						className="editor-stage-footer-btn"
						trigger={renderTrigger('portrait')}
						items={flow.menuItems(
							targetFor(portraitAsset, 'portrait'),
							disabled,
						)}
					/>
				</span>
			)}
			{flow.modals}
		</section>
	)
}
