import type { CommandInput, CommandOutput } from '@novelive/creator/contract'
import { useState } from 'react'
import { useTranslation } from 'react-i18next'
import { Button, ConfirmDialog, StatusWord, ZoomTile } from '../../kit'
import s from './Sample.module.css'

type Art = NonNullable<CommandOutput<'sample.run'>['art']>
type Target = Art['targets'][number]
type Request = CommandInput<'sample.drawArt'>

export function SampleArt({
	workId,
	chapterId,
	sampleId,
	art,
	adopted,
	busy,
	drawing,
	stop,
	draw,
	settings,
}: {
	workId: string
	chapterId: string
	sampleId: string
	art: Art
	adopted: boolean
	busy: boolean
	drawing: boolean
	stop?: () => void
	draw: (request: Request) => void
	settings: () => void
}) {
	const { t } = useTranslation('create')
	const [order, setOrder] = useState<Request>()
	const { targets, painter } = art
	const missing = targets.filter((item) => item.status === 'missing')
	const model =
		painter?.model && !painter.problems.length
			? [painter.provider?.name, painter.model.label || painter.model.id]
					.filter(Boolean)
					.join(' / ')
			: ''
	const retryable = (item: Target) =>
		item.status === 'failed' || item.status === 'changed'
	const actionable =
		!adopted && !drawing && (missing.length > 0 || targets.some(retryable))
	const status = {
		missing: t('待画'),
		drawing: t('绘制中'),
		ready: t('可复用'),
		failed: t('未画成'),
		unknown: t('结果待核实'),
		changed: t('设定已变'),
	}
	const label = (item: Target) =>
		item.kind === 'background'
			? t('背景「{{name}}」', { name: item.name })
			: t('人物「{{name}}」', { name: item.name })
	const propose = (items: Target[]) =>
		setOrder({
			workId,
			chapterId,
			sampleId,
			revision: art.revision,
			assetIds: items.map((item) => item.assetId),
			imageRequests: items.length,
		})
	const requested = targets.filter((item) =>
		order?.assetIds.includes(item.assetId),
	)
	const ready = targets.filter((item) => item.status === 'ready')
	const unknown = targets.filter((item) => item.status === 'unknown')
	return (
		<>
			<div className={s.targets} data-testid="sample-art" aria-live="polite">
				{targets.map((item) => (
					<div key={item.assetId} className={s.target}>
						{item.cachePath && (
							<ZoomTile
								variant="thumb"
								fit="contain"
								src={window.novelive.resourceUrl(item.cachePath)}
								alt={label(item)}
							/>
						)}
						<span className={s.name} title={label(item)}>
							{label(item)}
						</span>
						{actionable &&
						model &&
						item.status === 'missing' &&
						missing.length > 1 ? (
							<Button
								size="sm"
								disabled={busy}
								aria-label={t('新画「{{name}}」', { name: item.name })}
								onClick={() => propose([item])}
							>
								{t('新画 {{images}} 张', { images: 1 })}
							</Button>
						) : (
							<StatusWord
								tone={
									item.status === 'unknown' || retryable(item)
										? 'warning'
										: 'neutral'
								}
							>
								{item.drawn
									? adopted
										? t('待采用')
										: t('已画好')
									: status[item.status]}
							</StatusWord>
						)}
						{actionable && model && retryable(item) && (
							<Button
								size="sm"
								disabled={busy}
								aria-label={t('重画「{{name}}」', { name: item.name })}
								onClick={() => propose([item])}
							>
								{t('重画')}
							</Button>
						)}
					</div>
				))}
				{drawing ? (
					stop && (
						<Button size="sm" onClick={stop}>
							{t('停止')}
						</Button>
					)
				) : actionable && !model ? (
					<>
						{missing.length > 0 &&
							t('新画 {{images}} 张', { images: art.imageRequests })}
						<Button size="sm" disabled={busy} onClick={settings}>
							{t('前往模型设置')}
						</Button>
					</>
				) : actionable ? (
					<>
						<span className={`${s.name} ${s.model}`} title={model}>
							{model}
						</span>
						{missing.length > 0 && (
							<Button
								size="sm"
								disabled={busy}
								onClick={() => propose(missing)}
							>
								{t('新画 {{images}} 张', { images: art.imageRequests })}
							</Button>
						)}
					</>
				) : null}
			</div>
			{unknown.length > 0 && (
				<p role="status">
					{t(
						'{{names}}未收到图片，服务商可能已计费。核实前不会重发，也不影响采用其他图片。',
						{
							names: unknown.map(label).join(t('、')),
						},
					)}
				</p>
			)}
			{order && (
				<ConfirmDialog
					open
					title={t('确认新画 {{images}} 张图？', {
						images: order.imageRequests,
					})}
					message={
						<>
							{t('新画：{{names}}。', {
								names: requested.map(label).join(t('、')),
							})}
							{ready.length > 0 &&
								t('直接使用：{{names}}。', {
									names: ready.map(label).join(t('、')),
								})}
							{requested.some((item) => item.status === 'changed') &&
								t('将按当前设定重画，采用后才会替换正式图。')}
							{t(
								'向 {{model}} 请求图片 {{images}} 次，不请求文字模型。失败不会自动重发，费用以供应商为准。',
								{ model, images: order.imageRequests },
							)}
						</>
					}
					confirmLabel={t('确认绘制')}
					onCancel={() => setOrder(undefined)}
					onConfirm={() => {
						setOrder(undefined)
						draw(order)
					}}
				/>
			)}
		</>
	)
}
