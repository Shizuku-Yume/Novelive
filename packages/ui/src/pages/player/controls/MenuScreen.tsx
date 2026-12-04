import {
	BookmarkCheck,
	BookmarkPlus,
	BookOpen,
	EyeOff,
	FastForward,
	FolderOpen,
	FolderSearch,
	History,
	LibraryBig,
	LogOut,
	Play,
	Save,
	Settings2,
} from 'lucide-react'
import { Toggle } from '../../../components/Form'
import { scoped } from '../../../i18n'
import { renderIcon } from './QuickBar'
import type { PlayerControlState } from './usePlayerControlState'

const t = scoped('player')

export function MenuScreen({
	state,
	canSave,
	hasQuickSave,
	editorButton,
	onWorkPage,
	onLibrary,
	onRelocate,
	relocating,
}: {
	state: PlayerControlState
	canSave: boolean
	hasQuickSave: boolean
	editorButton: React.ReactNode
	onWorkPage?: () => void
	onLibrary?: () => void
	onRelocate?: () => void
	relocating?: boolean
}) {
	const icon = renderIcon
	const switchRow = (
		label: string,
		on: boolean,
		change: (next: boolean) => void,
		Icon?: typeof Play,
	) => (
		<div className="nl-control-row">
			{Icon ? icon(Icon, 17) : null}
			<span className="nl-control-row-label">{label}</span>
			<Toggle on={on} onChange={change} aria-label={label} />
		</div>
	)
	return (
		<>
			<button type="button" onClick={() => state.setScreen(null)}>
				{icon(Play, 17)}
				{t('返回游戏')}
			</button>
			<button
				type="button"
				disabled={!canSave}
				onClick={() => state.setScreen('save')}
			>
				{icon(Save, 17)}
				{t('存档')}
			</button>
			<button type="button" onClick={() => state.setScreen('load')}>
				{icon(FolderOpen, 17)}
				{t('读档')}
			</button>
			<button type="button" onClick={() => state.setScreen('history')}>
				{icon(History, 17)}
				{t('历史记录')}
			</button>
			<button type="button" onClick={() => state.setScreen('chapters')}>
				{icon(BookOpen, 17)}
				{t('章节')}
			</button>
			<button type="button" onClick={() => state.setScreen('settings')}>
				{icon(Settings2, 17)}
				{t('设置')}
			</button>
			{editorButton}
			{onRelocate && (
				<button type="button" disabled={relocating} onClick={onRelocate}>
					{icon(FolderSearch, 17)}
					{relocating ? t('正在记住位置…') : t('记住这个工程位置')}
				</button>
			)}
			<hr className="nl-menu-divider" />
			{onWorkPage && (
				<button type="button" onClick={() => state.setConfirmExit(true)}>
					{icon(LogOut, 17)}
					{t('返回作品页')}
				</button>
			)}
			{onLibrary && (
				<button type="button" onClick={onLibrary}>
					{icon(LibraryBig, 17)}
					{t('返回书库')}
				</button>
			)}
			{(onWorkPage || onLibrary) && <hr className="nl-menu-divider" />}
			<div className="nl-menu-secondary">
				<button
					type="button"
					disabled={!canSave}
					onClick={() => void state.slotAction({ kind: 'quick' }, true)}
				>
					{icon(BookmarkPlus, 17)}
					{t('快速存档')}
				</button>
				<button
					type="button"
					disabled={!hasQuickSave}
					onClick={() => void state.slotAction({ kind: 'quick' }, false)}
				>
					{icon(BookmarkCheck, 17)}
					{t('快速读档')}
				</button>
				{switchRow(
					t('自动播放'),
					state.auto,
					() => state.setAuto(!state.auto),
					Play,
				)}
				{switchRow(
					t('跳过已读'),
					state.settings.skipRead,
					() => state.update('skipRead', !state.settings.skipRead),
					FastForward,
				)}
				<button
					type="button"
					onClick={() => {
						state.setScreen(null)
						state.setHidden(true)
					}}
				>
					{icon(EyeOff, 17)}
					{t('隐藏界面')}
				</button>
			</div>
		</>
	)
}
