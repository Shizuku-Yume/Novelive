import { Sparkles } from 'lucide-react'
import { Chip, IconButton, Tooltip } from '../../components'
import { scoped } from '../../i18n'
import { entryLayer } from './bibleHelpers'

const t = scoped('bible')

/** 状态标记统一约定：候选需要处理用强调，已确认安静展示 */
export function StatusChip({ status }: { status: string }) {
	if (status === 'confirmed') return <Chip>{t('已确认')}</Chip>
	return <Chip active>{t('候选')}</Chip>
}

/** 唯一的问 Agent 入口：卡片头部常显，列表行内由 row-actions 悬停露出 */
export function AskAgentButton({
	onAskAgent,
	entryId,
}: {
	onAskAgent: ((entryId: string) => void) | undefined
	entryId: string
}) {
	if (!onAskAgent) return null
	return (
		<IconButton
			icon={Sparkles}
			label={t('问 Agent 修改')}
			size={28}
			onClick={() => onAskAgent(entryId)}
		/>
	)
}

/** 来源层级标记：系列 / 卷 / 作品（下级同名条目整条覆盖上级） */
export function LayerChip({ entry }: { entry: unknown }) {
	const layer = entryLayer(entry)
	if (layer === undefined) return null
	const label =
		layer === 'series' ? t('系列') : layer === 'volume' ? t('卷') : t('作品')
	return (
		<Tooltip text={t('下级同名条目会整条覆盖这一条')}>
			<Chip>{label}</Chip>
		</Tooltip>
	)
}
