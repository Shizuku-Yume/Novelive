import {
	BookmarkPlus,
	BookOpen,
	Check,
	History,
	MoreHorizontal,
	Pause,
	Play,
	Redo2,
	RotateCcw,
	ScrollText,
	Square,
	Undo2,
	WandSparkles,
} from 'lucide-react'
import { Button, IconButton } from '../../components/Button'
import { Dropdown } from '../../components/Dropdown'
import { Tooltip } from '../../components/Extended'
import { scoped } from '../../i18n'

const t = scoped('editor')

export interface EditorToolbarProps {
	hasScene: boolean
	source: boolean
	preview: boolean
	paused: boolean
	undoLinesCount: number
	redoStackCount: number
	dirty: boolean
	pendingRefresh: boolean
	busy: boolean
	onToggleSource(): void
	onStartPreview(): void
	onTogglePause(): void
	onStopPreview(): void
	onUndo(): void
	onRedo(): void
	onOpenHistory(): void
	onOpenRules(): void
	onOpenRewrite(): void
	onDiscard(): void
	onSave(): void
	/** 窄容器（<1100px）下剧本轨收成右侧抽屉：按钮只在该档显示（CSS 控制）。 */
	onOpenRailDrawer(): void
}

export function EditorToolbar({
	hasScene,
	source,
	preview,
	paused,
	undoLinesCount,
	redoStackCount,
	dirty,
	pendingRefresh,
	busy,
	onToggleSource,
	onStartPreview,
	onTogglePause,
	onStopPreview,
	onUndo,
	onRedo,
	onOpenHistory,
	onOpenRules,
	onOpenRewrite,
	onDiscard,
	onSave,
	onOpenRailDrawer,
}: EditorToolbarProps) {
	return (
		<div className="editor-actions">
			<Button
				icon={BookOpen}
				aria-label={t('原文')}
				aria-pressed={source}
				data-active={source || undefined}
				disabled={!hasScene}
				onClick={onToggleSource}
			>
				{t('原文')}
			</Button>
			<Button
				icon={ScrollText}
				className="editor-rail-toggle"
				aria-label={t('剧本')}
				disabled={!hasScene}
				onClick={onOpenRailDrawer}
			>
				{t('剧本')}
			</Button>
			{preview ? (
				<>
					<Button
						icon={paused ? Play : Pause}
						aria-label={paused ? t('继续') : t('暂停')}
						disabled={!hasScene || busy}
						onClick={onTogglePause}
					>
						{paused ? t('继续') : t('暂停')}
					</Button>
					<Button
						icon={Square}
						aria-label={t('停止预览')}
						disabled={!hasScene}
						onClick={onStopPreview}
					>
						{t('停止')}
					</Button>
				</>
			) : (
				<Button
					icon={Play}
					aria-label={t('从当前句预览')}
					disabled={!hasScene || busy}
					onClick={onStartPreview}
				>
					{t('预览')}
				</Button>
			)}
			<Button
				variant="secondary"
				icon={WandSparkles}
				disabled={!hasScene || busy || dirty}
				onClick={onOpenRewrite}
			>
				{t('重写本场景')}
			</Button>
			<Dropdown
				label={t('更多')}
				className="editor-toolbar-dropdown nl-btn"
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
			<Tooltip
				text={
					undoLinesCount || dirty
						? t('撤销（Ctrl/⌘+Z）')
						: t('没有可撤销的修改')
				}
			>
				<IconButton
					icon={Undo2}
					size={32}
					label={t('撤销')}
					disabled={(!undoLinesCount && !dirty) || busy}
					onClick={onUndo}
				/>
			</Tooltip>
			<Tooltip
				text={
					redoStackCount ? t('重做（Ctrl/⌘+Shift+Z）') : t('没有可重做的修改')
				}
			>
				<IconButton
					icon={Redo2}
					size={32}
					label={t('重做')}
					disabled={!redoStackCount || dirty || busy}
					onClick={onRedo}
				/>
			</Tooltip>
			<div className="editor-save-slot">
				{dirty || pendingRefresh ? (
					<>
						<Button
							variant="ghost"
							icon={RotateCcw}
							disabled={busy}
							onClick={onDiscard}
						>
							{t('放弃')}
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
					</>
				) : (
					<span className="editor-saved-note">
						<Check aria-hidden="true" size={13} strokeWidth={1.8} />
						{t('已保存')}
					</span>
				)}
			</div>
		</div>
	)
}
