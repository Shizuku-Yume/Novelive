import type { PlayerSettings } from '../../../../../player/src/contract/playback'
import { Slider } from '../../../components/Extended'
import { Toggle } from '../../../components/Form'
import { scoped } from '../../../i18n'
import {
	textSpeedFromSlider,
	textSpeedSliderMax,
	textSpeedSliderMin,
	textSpeedToSlider,
} from './controller'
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
		key: 'autoPlaySpeedMultiplier' | 'fontSize' | 'dialogueOpacity',
		min: number,
		max: number,
		step: number,
		suffix?: string,
	) => (
		<div className="nl-setting-slider">
			<span className="nl-setting-label">{label}</span>
			<Slider
				aria-label={label}
				min={min}
				max={max}
				step={step}
				value={Math.round(settings[key] * 100) / 100}
				suffix={suffix}
				onChange={(value) => state.update(key, Math.round(value * 100) / 100)}
			/>
		</div>
	)
	const switchRow = (
		label: string,
		on: boolean,
		change: (next: boolean) => void,
	) => (
		<div className="nl-control-row">
			<span className="nl-control-row-label">{label}</span>
			<Toggle on={on} onChange={change} aria-label={label} />
		</div>
	)
	return (
		<div className="nl-settings-card">
			{sliderRow(
				t('自动播放倍率'),
				'autoPlaySpeedMultiplier',
				0.25,
				3,
				0.25,
				'×',
			)}
			<div className="nl-setting-slider nl-setting-slider-speed">
				<span className="nl-setting-label">{t('文字速度')}</span>
				<Slider
					aria-label={t('文字速度')}
					min={textSpeedSliderMin}
					max={textSpeedSliderMax}
					step={1}
					value={textSpeedToSlider(settings.textMillisecondsPerCharacter)}
					onChange={(value) =>
						state.update(
							'textMillisecondsPerCharacter',
							textSpeedFromSlider(value),
						)
					}
				/>
				<span className="nl-setting-slider-ends" aria-hidden="true">
					<span>{t('慢')}</span>
					<span>{t('快')}</span>
				</span>
			</div>
			{sliderRow(t('字号'), 'fontSize', 15, 48, 1, 'px')}
			{sliderRow(t('对话框不透明度'), 'dialogueOpacity', 0.1, 1, 0.05)}
			<hr className="nl-menu-divider" />
			{switchRow(t('全屏'), settings.fullscreen, () => void state.fullscreen())}
			<hr className="nl-menu-divider" />
			<div className="nl-control-row">
				<span>{t('对话框样式')}</span>
				<fieldset className="nl-segmented" aria-label={t('对话框样式')}>
					{(
						[
							['soft', t('柔边通栏')],
							['paper', t('浅色纸笺')],
						] as const
					).map(([value, label]) => (
						<button
							key={value}
							type="button"
							aria-pressed={settings.dialogueStyle === value}
							onClick={() => state.update('dialogueStyle', value)}
						>
							{label}
						</button>
					))}
				</fieldset>
			</div>
		</div>
	)
}
