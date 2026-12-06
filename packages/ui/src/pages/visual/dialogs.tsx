import { useNavigate } from 'react-router-dom'
import { ConfirmDialog } from '../../components/Extended'
import { scoped } from '../../i18n'
import { workRoute } from '../../routes/production'

const t = scoped('visual')

/**
 * 「触发开工的那次定稿」的确认（规格：确认只是提示不是闸门——制作不等
 * 确认；fx-ui Revision §3：是去留选择，不是强制跳转）。弹出时机由调用方
 * 判定：定稿命令返回快照里 firstChapterReady 由 false 变 true。
 */
export function StartConfirmDialog({
	workId,
	open,
	onClose,
}: {
	workId: string
	open: boolean
	/** 创作者选了「留下」（或关掉弹窗）：工作台不跳走，继续调其余卡。 */
	onClose(): void
}) {
	const navigate = useNavigate()
	return (
		<ConfirmDialog
			open={open}
			title={t('第一章开始制作')}
			message={t(
				'画风和第一章主要角色都已定稿，将开始制作第一章。其余角色和造型还可以继续在这里调整。',
			)}
			confirmLabel={t('去制作页')}
			cancelLabel={t('留下')}
			testId="start-confirm-dialog"
			confirmTestId="start-confirm-ok"
			onConfirm={() => {
				onClose()
				navigate(workRoute('production', workId))
			}}
			onCancel={onClose}
		/>
	)
}

/**
 * 「改回草稿」的确认（研究 §一：改回草稿时说清楚会让多少图过期）。
 * `staleCount` 是这张卡已用于出图的张数——重开后这些图标为过期；
 * 0 / undefined 时说明尚未用它出图，确认只讲重开的语义。
 */
export function ReopenWarning({
	open,
	staleCount,
	busy,
	onConfirm,
	onCancel,
}: {
	open: boolean
	/** 已用这张卡画好、重开后会标为过期的图片张数。 */
	staleCount?: number
	busy?: boolean
	onConfirm(): void
	onCancel(): void
}) {
	return (
		<ConfirmDialog
			open={open}
			title={t('改回草稿')}
			message={
				staleCount !== undefined && staleCount > 0
					? t('改回草稿后，已用它画好的 {{count}} 张图会标为过期。', {
							count: staleCount,
						})
					: t('改回草稿后可以重新调整这张卡；尚未开工的图会重新等待。')
			}
			confirmLabel={t('改回草稿')}
			cancelLabel={t('取消')}
			busy={busy}
			testId="reopen-warning"
			confirmTestId="reopen-confirm"
			onConfirm={onConfirm}
			onCancel={onCancel}
		/>
	)
}
