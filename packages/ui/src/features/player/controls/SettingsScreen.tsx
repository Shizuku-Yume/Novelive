import type { PlayerSettings } from '@novelive/player/contract'
import { Maximize2, Minimize2 } from 'lucide-react'
import { scoped } from '../../../i18n'
import { Button, SegmentedTabs, Slider, Toggle } from '../../../kit'
import {
	textSpeedFromSlider,
	textSpeedSliderMax,
	textSpeedSliderMin,
	textSpeedToSlider,
} from '../../playback'
import type { PlayerControlState } from './usePlayerControlState'

const t = scoped('player')

export function SettingsScreen({
	state,
	settings,
}: {
	state: PlayerControlState
	settings: PlayerSettings
}) {
	const sliderRow = (
		label: string,
		key:
			| 'autoPlaySpeedMultiplier'
			| 'fontSize'
			| 'dialogueOpacity'
			| 'textMillisecondsPerCharacter',
		min: number,
		max: number,
		step: number,
		readout: string,
	) => {
		const speed = key === 'textMillisecondsPerCharacter'
		return (
			<div className="play-setting-row">
				<span>{label}</span>
				<Slider
					aria-label={label}
					min={min}
					max={max}
					step={step}
					showReadout={false}
					value={
						speed
							? textSpeedToSlider(settings[key])
							: Math.round(settings[key] * 100) / 100
					}
					onChange={(value) =>
						state.update(
							key,
							speed
								? textSpeedFromSlider(value)
								: Math.round(value * 100) / 100,
						)
					}
				/>
				<span className="play-setting-value">{readout}</span>
			</div>
		)
	}
	return (
		<div className="play-settings">
			{sliderRow(
				t('自动播放倍率'),
				'autoPlaySpeedMultiplier',
				0.25,
				3,
				0.25,
				`${settings.autoPlaySpeedMultiplier}×`,
			)}
			{sliderRow(
				t('文字速度'),
				'textMillisecondsPerCharacter',
				textSpeedSliderMin,
				textSpeedSliderMax,
				1,
				settings.textMillisecondsPerCharacter
					? t('{{ms}} 毫秒/字', { ms: settings.textMillisecondsPerCharacter })
					: t('即时'),
			)}
			{sliderRow(t('字号'), 'fontSize', 12, 48, 1, `${settings.fontSize}px`)}
			{sliderRow(
				t('对话框不透明度'),
				'dialogueOpacity',
				0.1,
				1,
				0.05,
				`${Math.round(settings.dialogueOpacity * 100)}%`,
			)}
			<div className="play-setting-row">
				<span>{t('对话框样式')}</span>
				<SegmentedTabs<PlayerSettings['dialogueStyle']>
					className="play-setting-choice"
					ariaLabel={t('对话框样式')}
					value={settings.dialogueStyle}
					items={[
						{ value: 'soft', label: t('柔边通栏') },
						{ value: 'paper', label: t('浅色纸笺') },
					]}
					onChange={(value) => state.update('dialogueStyle', value)}
				/>
			</div>
			{settings.dialogueStyle === 'soft' && (
				<div className="play-setting-row play-reading-options">
					<span>{t('本作阅读风格')}</span>
					<SegmentedTabs<typeof state.readingTheme>
						className="play-setting-choice"
						ariaLabel={t('本作阅读风格')}
						value={state.readingTheme}
						items={[
							{ value: 'default', label: t('默认') },
							{ value: 'ink', label: t('墨青') },
							{ value: 'brass', label: t('铜版') },
							{ value: 'prism', label: t('星辉') },
						]}
						onChange={state.chooseReadingTheme}
					/>
					{state.showTitlePreview && (
						<Button
							className="play-preview-title"
							disabled={!state.canPreviewTitle}
							onClick={state.previewTitle}
						>
							{t('预览标题')}
						</Button>
					)}
				</div>
			)}
			<div className="play-setting-row">
				<span>{t('跳过已读')}</span>
				<SegmentedTabs
					className="play-setting-choice"
					ariaLabel={t('跳过已读')}
					value={settings.skipRead ? 'on' : 'off'}
					items={[
						{ value: 'off', label: t('关') },
						{ value: 'on', label: t('开') },
					]}
					onChange={(value) => state.update('skipRead', value === 'on')}
				/>
			</div>
			<div className="play-setting-row">
				<span>{t('角色光照')}</span>
				<Toggle
					aria-label={t('角色光照')}
					on={settings.characterLighting}
					onChange={(on) => state.update('characterLighting', on)}
				/>
			</div>
			{(['muted', 'ambienceEnabled', 'musicEnabled'] as const).map((key) => {
				const label =
					key === 'muted'
						? t('静音')
						: key === 'ambienceEnabled'
							? t('环境声')
							: t('配乐')
				return (
					<div className="play-setting-row" key={key}>
						<span>{label}</span>
						<Toggle
							aria-label={label}
							on={settings[key]}
							onChange={(on) => state.update(key, on)}
						/>
					</div>
				)
			})}
			<div className="play-setting-row">
				<span>{t('全屏')}</span>
				<Button
					icon={settings.fullscreen ? Minimize2 : Maximize2}
					onClick={state.fullscreen}
				>
					{settings.fullscreen ? t('退出全屏') : t('进入全屏')}
				</Button>
			</div>
		</div>
	)
}
