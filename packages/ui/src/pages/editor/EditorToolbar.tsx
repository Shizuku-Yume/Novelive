import {
	BookmarkPlus,
	BookOpen,
	History,
	MoreHorizontal,
	Play,
	Redo2,
	RotateCcw,
	Undo2,
	WandSparkles,
} from 'lucide-react'
import { Button } from '../../components/Button'
import { Chip } from '../../components/Card'
import { Dropdown } from '../../components/Dropdown'
import { Tooltip } from '../../components/Extended'
import { scoped } from '../../i18n'

const t = scoped('editor')

export interface EditorToolbarProps {
	hasScene: boolean
	source: boolean
	preview: boolean
	undoLinesCount: number
	redoStackCount: number
	dirty: boolean
	pendingRefresh: boolean
	busy: boolean
	onToggleSource(): void
	onStartPreview(): void
	onUndo(): void
	onRedo(): void
	onOpenHistory(): void
	onOpenRules(): void
	onOpenRewrite(): void
	onDiscard(): void
	onSave(): void
}

export function EditorToolbar({
	hasScene,
	source,
	preview,
	undoLinesCount,
	redoStackCount,
	dirty,
	pendingRefresh,
	busy,
	onToggleSource,
	onStartPreview,
	onUndo,
	onRedo,
	onOpenHistory,
	onOpenRules,
	onOpenRewrite,
	onDiscard,
	onSave,
}: EditorToolbarProps) {
	return (
		<div className="editor-actions">
			<Tooltip text={t('打开 / 收起原文对照')}>
				<Button
					icon={BookOpen}
					aria-label={t('原文对照')}
					aria-expanded={source}
					data-active={source || undefined}
					disabled={!hasScene}
					onClick={onToggleSource}
				/>
			</Tooltip>
			<Tooltip
				text={
					preview ? t('重新从当前句预览') : t('预览：从当前句开始在舞台上播放')
				}
			>
				<Button
					icon={Play}
					aria-label={t('从当前句预览')}
					disabled={!hasScene || busy}
					onClick={onStartPreview}
				/>
			</Tooltip>
			<Tooltip
				text={
					undoLinesCount || dirty
						? t('撤销（Ctrl/⌘+Z）')
						: t('没有可撤销的修改')
				}
			>
				<Button
					icon={Undo2}
					aria-label={t('撤销')}
					disabled={(!undoLinesCount && !dirty) || busy}
					onClick={onUndo}
				/>
			</Tooltip>
			<Tooltip
				text={
					redoStackCount ? t('重做（Ctrl/⌘+Shift+Z）') : t('没有可重做的修改')
				}
			>
				<Button
					icon={Redo2}
					aria-label={t('重做')}
					disabled={!redoStackCount || dirty || busy}
					onClick={onRedo}
				/>
			</Tooltip>
			<Dropdown
				label={t('更多')}
				className="editor-toolbar-dropdown nl-btn glass-panel"
				trigger={
					<MoreHorizontal aria-hidden="true" size={16} strokeWidth={1.8} />
				}
				items={[
					{
						label: t('修改历史'),
						icon: History,
						disabled: !hasScene || busy,
						onSelect: onOpenHistory,
					},
					{
						label: t('存为规则'),
						icon: BookmarkPlus,
						disabled: !hasScene || busy,
						onSelect: onOpenRules,
					},
				]}
			/>
			<Button
				variant="primary"
				icon={WandSparkles}
				disabled={!hasScene || busy || dirty}
				onClick={onOpenRewrite}
			>
				{t('让 Agent 重写本场景')}
			</Button>
			{(dirty || pendingRefresh) && (
				<div className="editor-draft-actions">
					{dirty && <Chip>{t('未保存')}</Chip>}
					<Button
						variant="ghost"
						icon={RotateCcw}
						disabled={busy}
						onClick={onDiscard}
					>
						{t('放弃修改')}
					</Button>
					<Tooltip text={t('保存修改（Ctrl/⌘+S）')}>
						<Button
							variant="primary"
							disabled={!dirty || busy}
							onClick={onSave}
						>
							{t('保存')}
						</Button>
					</Tooltip>
				</div>
			)}
		</div>
	)
}
