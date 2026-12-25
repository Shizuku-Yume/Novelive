import {
	ChevronLeft,
	EyeOff,
	FastForward,
	FolderOpen,
	FolderSearch,
	History,
	Images,
	Library,
	List,
	type LucideIcon,
	MessageSquare,
	Pencil,
	Play,
	Save,
	SlidersHorizontal,
	Zap,
} from 'lucide-react'
import { useLocation, useNavigate } from 'react-router-dom'
import { scoped } from '../../../i18n'
import { Button, Toggle } from '../../../kit'
import { useSessions } from '../../sessions'
import type { PlayerControlsProps } from './control-types'
import { renderIcon } from './QuickBar'
import type { PlayerControlState } from './usePlayerControlState'

const t = scoped('player')

export function MenuScreen({
	state,
	project,
	onEditor,
	controller,
	exit,
	onLibrary,
	onRelocate,
	relocating,
}: Pick<
	PlayerControlsProps,
	| 'project'
	| 'onEditor'
	| 'controller'
	| 'exit'
	| 'onLibrary'
	| 'onRelocate'
	| 'relocating'
> & {
	state: PlayerControlState
}) {
	const { setScreen, canSave, hasQuickSave } = state
	const { state: route } = useLocation()
	const go = useNavigate()
	const { open } = useSessions()
	const position = controller?.frame().position
	const row = (
		label: string,
		Icon: LucideIcon,
		action: () => void,
		disabled?: boolean,
	) => (
		<Button
			className="play-menu-row"
			variant="unstyled"
			disabled={disabled}
			onClick={action}
		>
			{renderIcon(Icon, 18)}
			{label}
		</Button>
	)
	function ask(role?: 'writer' | 'director') {
		setScreen(null)
		project?.ask(undefined, role)
	}
	return (
		<div className="play-menu">
			{row(t('回看记录'), History, () => setScreen('history'))}
			{row(t('存读档'), Save, () => setScreen('save'))}
			{row(t('章节选择'), List, () => setScreen('chapters'))}
			{row(t('游玩设置'), SlidersHorizontal, () => setScreen('settings'))}
			{project && (
				<>
					<hr className="play-menu-divider" />
					{row(t('选择图层'), Images, () => setScreen('layers'))}
					<Button
						className="play-menu-row"
						variant="unstyled"
						data-testid="player-menu-producer"
						onClick={() => ask()}
					>
						{renderIcon(MessageSquare, 18)}
						{t('问制作组')}
					</Button>
					{row(t('问编剧'), MessageSquare, () => ask('writer'))}
					{row(t('问导演'), MessageSquare, () => ask('director'))}
					{row(
						t('去剧本修改'),
						Pencil,
						() => {
							if (position) onEditor(position)
						},
						!position,
					)}
				</>
			)}
			{(exit || onLibrary) && (
				<>
					<hr className="play-menu-divider" />
					{onRelocate &&
						row(
							relocating ? t('正在记住位置…') : t('记住这个工程位置'),
							FolderSearch,
							onRelocate,
							relocating,
						)}
					{route?.returnSession &&
						route.returnSession.workId === route.player.workId &&
						row(t('返回会话', { ns: 'sessions' }), MessageSquare, () => {
							go(-1)
							open(route.returnSession)
						})}
					{exit && row(exit.label, ChevronLeft, exit.run)}
					{onLibrary && row(t('返回书库'), Library, onLibrary)}
				</>
			)}
			<hr className="play-menu-divider" />
			<div className="play-menu-secondary">
				{row(
					t('快速存档'),
					Zap,
					() => void state.slotAction({ kind: 'quick' }, true),
					!canSave,
				)}
				{row(
					t('快速读档'),
					FolderOpen,
					() => void state.slotAction({ kind: 'quick' }, false),
					!hasQuickSave,
				)}
				<div className="play-menu-row">
					{renderIcon(Play, 18)}
					<span>{t('自动播放')}</span>
					<Toggle
						on={state.auto}
						onChange={state.setAuto}
						aria-label={t('自动播放')}
					/>
				</div>
				<div className="play-menu-row">
					{renderIcon(FastForward, 18)}
					<span>{t('跳过已读')}</span>
					<Toggle
						on={state.settings.skipRead}
						onChange={(on) => state.update('skipRead', on)}
						aria-label={t('跳过已读')}
					/>
				</div>
				{row(t('隐藏界面'), EyeOff, () => {
					setScreen(null)
					state.setHidden(true)
				})}
			</div>
		</div>
	)
}
