import type { CommandOutput } from '@novelive/creator/contract'
import { ChevronDown, Image as ImageIcon, User } from 'lucide-react'
import { type ReactNode, useEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { Link } from 'react-router-dom'
import { Spinner } from '../../components/Button'
import { Dropdown } from '../../components/Dropdown'
import { usePresence } from '../../components/Motion'
import {
	type RegenerateTarget,
	useRegenerate,
} from '../../components/regenerate/useRegenerate'
import { ScrollArea } from '../../components/ScrollArea'
import { type AssetLabelInfo, formatAssetLabel } from '../../format/asset'
import { scoped } from '../../i18n'
import { speakerDisplayName } from './display'
import type { StageCastMember } from './scene-assets'

const t = scoped('editor')

type AssetEntry = CommandOutput<'editor.open'>['registry']['entries'][number]

type ImageKind = 'bg' | 'portrait'

const isBackgroundLike = (asset: AssetEntry) =>
	asset.type === 'location' || asset.type === 'cg' || asset.type === 'variant'

const isPortraitLike = (asset: AssetEntry) =>
	asset.type === 'character' || asset.type === 'expression'

const hasImage = (status: string) =>
	status === 'drawn' || status === 'placeholder'

function assetUrl(path: string | undefined) {
	return path ? window.novelive.resourceUrl(path) : undefined
}

interface TileDef {
	key: string
	kind: ImageKind
	/** 当前在舞台上代表这一格的素材（背景 / 角色当下表情立绘）。 */
	asset: AssetEntry | undefined
	/** 角色格的角色 id；背景格为 undefined。 */
	charId?: string
	label: string
	sublabel: string
	speaking: boolean
}

export interface CastStripProps {
	workId: string
	assets: readonly AssetEntry[]
	registry: readonly AssetEntry[]
	speakerNames: Readonly<Record<string, string>>
	cast: readonly StageCastMember[]
	activeBackgroundId: string | undefined
	activeSpeakerId: string | undefined
	assetInfo: AssetLabelInfo
	disabled: boolean
	run(action: () => Promise<void>): Promise<void>
	onApplied(assetId: string): Promise<void>
	onRegeneratingChange?(target: 'bg' | 'portrait' | null): void
	onExpressionChange?(assetId: string): void
}

/**
 * 舞台资产条：背景 + 每位在场角色一格 56px 瓷贴。
 * 点开 320px 弹层——背景给出变体表与重绘动作，角色给出表情网格、
 * 重绘动作与设定集链接。slug 一律经 formatAssetLabel 中文化。
 */
export function CastStrip({
	workId,
	assets,
	registry,
	speakerNames,
	cast,
	activeBackgroundId,
	activeSpeakerId,
	assetInfo,
	disabled,
	onApplied,
	onRegeneratingChange,
	onExpressionChange,
}: CastStripProps) {
	const flow = useRegenerate({
		workId,
		onApplied: async (assetId) => {
			await onApplied(assetId)
		},
	})

	const runningKind: ImageKind | null = flow.running
		? flow.running.target.kind === 'bg'
			? 'bg'
			: 'portrait'
		: null
	useEffect(() => {
		onRegeneratingChange?.(runningKind)
	}, [runningKind, onRegeneratingChange])

	const [openKey, setOpenKey] = useState<string | null>(null)
	const [panelPos, setPanelPos] = useState({ top: 0, left: 0 })
	const stripRef = useRef<HTMLDivElement>(null)
	const panelRef = useRef<HTMLDivElement>(null)
	const { mounted, state } = usePresence(openKey !== null, 140)

	useEffect(() => {
		if (openKey === null) return
		const onPointer = (event: MouseEvent) => {
			const target = event.target as Node
			if (panelRef.current?.contains(target)) return
			if (target instanceof Element && target.closest('[role="menu"]')) return
			if (
				stripRef.current
					?.querySelector(`[data-tile="${openKey}"]`)
					?.contains(target)
			)
				return
			setOpenKey(null)
		}
		const onKey = (event: KeyboardEvent) => {
			if (event.key === 'Escape') {
				event.stopPropagation()
				setOpenKey(null)
			}
		}
		document.addEventListener('mousedown', onPointer)
		window.addEventListener('keydown', onKey, true)
		return () => {
			document.removeEventListener('mousedown', onPointer)
			window.removeEventListener('keydown', onKey, true)
		}
	}, [openKey])

	const bgAsset =
		assets.find((asset) => asset.id === activeBackgroundId) ??
		assets.find(isBackgroundLike)

	const tiles: TileDef[] = []
	if (bgAsset || assets.some(isBackgroundLike)) {
		const asset = bgAsset
		tiles.push({
			key: 'bg',
			kind: 'bg',
			asset,
			label: t('背景'),
			sublabel: asset ? formatAssetLabel(asset.id, assetInfo) : '',
			speaking: false,
		})
	}
	for (const member of cast) {
		const asset = assets.find((entry) => entry.id === member.assetId)
		const charName = speakerDisplayName(speakerNames, member.charId)
		// 瓷贴主标签已是角色名，副标签去掉重复的角色名前缀（礼服 · 平静）。
		const sublabel = asset
			? formatAssetLabel(asset.id, assetInfo)
					.split(' · ')
					.slice(1)
					.join(' · ') || formatAssetLabel(asset.id, assetInfo)
			: ''
		tiles.push({
			key: `cast-${member.slot}-${member.charId}`,
			kind: 'portrait',
			asset,
			charId: member.charId,
			label: charName,
			sublabel,
			speaking: member.charId === activeSpeakerId,
		})
	}

	if (!tiles.length) return null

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

	const openTile = (tile: TileDef, el: HTMLElement) => {
		if (openKey === tile.key) {
			setOpenKey(null)
			return
		}
		const bounds = el.getBoundingClientRect()
		const width = 320
		setPanelPos({
			top: bounds.top - 8,
			left: Math.max(8, Math.min(bounds.left, window.innerWidth - width - 8)),
		})
		setOpenKey(tile.key)
	}

	const openTileDef = tiles.find((tile) => tile.key === openKey)
	// 角色表情候选：与立绘同 `characterId/` 前缀的全部三段键（含当前）。
	const expressionChoices =
		openTileDef?.kind === 'portrait' && openTileDef.asset
			? registry.filter(
					(asset) =>
						isPortraitLike(asset) &&
						asset.id.split('/').length === 3 &&
						asset.id.split('/')[0] === openTileDef.asset?.id.split('/')[0] &&
						hasImage(asset.status),
				)
			: []
	const bgVariants =
		openTileDef?.kind === 'bg'
			? registry.filter(
					(asset) => isBackgroundLike(asset) && hasImage(asset.status),
				)
			: []

	const popoverBody: ReactNode = openTileDef ? (
		openTileDef.kind === 'bg' ? (
			<>
				{bgVariants.length > 0 && (
					<div className="editor-cast-variants">
						{bgVariants.map((asset) => (
							<span
								key={asset.id}
								className="editor-cast-variant"
								data-active={asset.id === openTileDef.asset?.id || undefined}
							>
								{formatAssetLabel(asset.id, assetInfo)}
							</span>
						))}
					</div>
				)}
				{openTileDef.asset && (
					<Dropdown
						label={t('重新生成背景')}
						className="editor-cast-regen nl-btn"
						trigger={
							<span className="editor-cast-regen-label">
								{runningKind === 'bg' ? <Spinner size={13} /> : null}
								{t('重新生成')}
							</span>
						}
						items={flow
							.menuItems(targetFor(openTileDef.asset, 'bg'), disabled)
							.map((item) => ({
								...item,
								onSelect: () => {
									setOpenKey(null)
									item.onSelect()
								},
							}))}
					/>
				)}
			</>
		) : (
			<>
				{expressionChoices.length > 0 && (
					<div className="editor-cast-expression-grid">
						{expressionChoices.map((asset) => {
							const fullLabel = formatAssetLabel(asset.id, assetInfo)
							const parts = fullLabel.split(' · ')
							const shortLabel =
								parts.length > 1 ? parts.slice(1).join(' · ') : fullLabel
							return (
								<button
									key={asset.id}
									type="button"
									className="editor-cast-expression"
									data-active={asset.id === openTileDef.asset?.id || undefined}
									disabled={disabled}
									title={fullLabel}
									aria-label={fullLabel}
									onClick={() => {
										onExpressionChange?.(asset.id)
										setOpenKey(null)
									}}
								>
									<img src={assetUrl(asset.path)} alt="" decoding="async" />
									<span>{shortLabel}</span>
								</button>
							)
						})}
					</div>
				)}
				<div className="editor-cast-row-actions">
					{openTileDef.asset && (
						<Dropdown
							label={t('重新生成立绘')}
							className="editor-cast-regen nl-btn"
							trigger={
								<span className="editor-cast-regen-label">
									{runningKind === 'portrait' ? <Spinner size={13} /> : null}
									{t('重新生成')}
								</span>
							}
							items={flow
								.menuItems(targetFor(openTileDef.asset, 'portrait'), disabled)
								.map((item) => ({
									...item,
									onSelect: () => {
										setOpenKey(null)
										item.onSelect()
									},
								}))}
						/>
					)}
					{openTileDef.charId && (
						<Link
							className="editor-cast-bible-link"
							to={`/work/${workId}/bible/characters/${openTileDef.charId}`}
						>
							{t('在设定集中查看')}
						</Link>
					)}
				</div>
			</>
		)
	) : null

	return (
		<div
			className="editor-cast-strip"
			ref={stripRef}
			role="toolbar"
			aria-label={t('场景图片')}
		>
			<ScrollArea className="editor-cast-scroll">
				<div className="editor-cast-row">
					{tiles.map((tile) => (
						<button
							key={tile.key}
							type="button"
							data-tile={tile.key}
							className="editor-cast-tile"
							data-speaking={tile.speaking || undefined}
							data-open={openKey === tile.key || undefined}
							disabled={disabled}
							onClick={(event) => openTile(tile, event.currentTarget)}
						>
							<span className="editor-cast-thumb" data-kind={tile.kind}>
								{tile.asset?.path ? (
									<img
										src={assetUrl(tile.asset.path)}
										alt=""
										decoding="async"
									/>
								) : tile.kind === 'bg' ? (
									<ImageIcon aria-hidden="true" size={16} strokeWidth={1.8} />
								) : (
									<User aria-hidden="true" size={16} strokeWidth={1.8} />
								)}
							</span>
							<span className="editor-cast-text">
								<span className="editor-cast-name">{tile.label}</span>
								{tile.sublabel && (
									<span className="editor-cast-sub">{tile.sublabel}</span>
								)}
							</span>
							<ChevronDown
								aria-hidden="true"
								size={13}
								strokeWidth={1.8}
								className="editor-cast-chevron"
							/>
						</button>
					))}
				</div>
			</ScrollArea>
			{mounted &&
				createPortal(
					<div
						ref={panelRef}
						className="editor-cast-panel"
						data-state={state}
						style={{ top: panelPos.top, left: panelPos.left }}
						role="dialog"
						aria-label={openTileDef?.label}
					>
						{popoverBody}
					</div>,
					document.body,
				)}
			{flow.modals}
		</div>
	)
}
