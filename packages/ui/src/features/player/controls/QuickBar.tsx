import {
	EyeOff,
	FastForward,
	FolderOpen,
	History,
	List,
	type LucideIcon,
	Maximize2,
	Menu,
	Minimize2,
	Pause,
	Play,
	Save,
	SkipBack,
	SkipForward,
	SlidersHorizontal,
	Volume2,
	VolumeX,
	X,
	Zap,
} from 'lucide-react'
import { scoped } from '../../../i18n'
import { Button } from '../../../kit'
import type { PlayerControlsProps } from './control-types'
import type { PlayerControlState } from './usePlayerControlState'

const t = scoped('player')

export function renderIcon(Icon: LucideIcon, size = 16) {
	return (
		<Icon
			className="play-control-icon"
			size={size}
			strokeWidth={1.8}
			aria-hidden="true"
		/>
	)
}

export function QuickBar({
	state,
	complete,
	onCloseProducer,
	exit,
	onLibrary,
}: Pick<
	PlayerControlsProps,
	'complete' | 'onCloseProducer' | 'exit' | 'onLibrary'
> & {
	state: PlayerControlState
}) {
	const quick = (
		Icon: LucideIcon,
		label: string,
		action: () => void,
		options: {
			pressed?: boolean
			disabled?: boolean
			tip?: string
		} = {},
	) => (
		<Button
			variant="unstyled"
			className="play-qbtn"
			data-tip={options.tip ?? label}
			aria-label={label}
			aria-pressed={options.pressed}
			disabled={options.disabled}
			onClick={(event) => {
				event.stopPropagation()
				onCloseProducer?.()
				action()
			}}
		>
			{renderIcon(Icon, complete ? 20 : 16)}
		</Button>
	)
	const { settings, auto, setScreen, canSave, hasQuickSave } = state
	const navigation = (
		<>
			{quick(Menu, t('菜单'), () => setScreen('menu'), {
				tip: t('播放菜单'),
			})}
			{exit
				? quick(X, exit.label, exit.run)
				: quick(X, t('返回书库'), onLibrary)}
		</>
	)
	if (complete)
		return (
			<div className="play-quick-bar play-finale-nav">
				<div className="play-qgroup">{navigation}</div>
			</div>
		)
	return (
		<div className="play-quick-bar">
			<div className="play-qgroup">
				{quick(SkipBack, t('上一句'), state.previous, {
					disabled: !state.canGoBack,
				})}
				{quick(auto ? Pause : Play, t('自动'), () => state.setAuto(!auto), {
					pressed: auto,
				})}
				{quick(
					FastForward,
					t('跳过已读'),
					() => state.update('skipRead', !settings.skipRead),
					{ pressed: settings.skipRead },
				)}
				{quick(SkipForward, t('下一句'), state.advance, {
					disabled: !state.canAdvance,
				})}
			</div>
			<span className="play-qsep" />
			<div className="play-qgroup">
				{quick(
					Zap,
					t('快存'),
					() => void state.slotAction({ kind: 'quick' }, true),
					{
						disabled: !canSave,
						tip: t('快速存档'),
					},
				)}
				{quick(
					FolderOpen,
					hasQuickSave ? t('快读') : t('暂无快速存档'),
					() => void state.slotAction({ kind: 'quick' }, false),
					{
						disabled: !hasQuickSave,
						tip: hasQuickSave ? t('快速读档') : t('暂无快速存档'),
					},
				)}
				{quick(History, t('记录'), () => setScreen('history'), {
					tip: t('回看记录'),
				})}
				{quick(Save, t('存读档'), () => setScreen('save'))}
				{quick(List, t('章节'), () => setScreen('chapters'), {
					tip: t('章节选择'),
				})}
				{state.hasAudio &&
					quick(
						settings.muted ? VolumeX : Volume2,
						settings.muted ? t('取消静音') : t('静音'),
						() => state.update('muted', !settings.muted),
						{ pressed: settings.muted },
					)}
				{quick(SlidersHorizontal, t('设置'), () => setScreen('settings'), {
					tip: t('游玩设置'),
				})}
			</div>
			<span className="play-qsep" />
			<div className="play-qgroup">
				{quick(EyeOff, t('隐藏'), () => state.setHidden(true), {
					tip: t('隐藏界面'),
				})}
				{quick(
					settings.fullscreen ? Minimize2 : Maximize2,
					settings.fullscreen ? t('退出全屏') : t('全屏'),
					state.fullscreen,
				)}
				{navigation}
			</div>
		</div>
	)
}
