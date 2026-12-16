import { Monitor, Moon, Sun } from 'lucide-react'
import { useTranslation } from 'react-i18next'
import { hasWorkingTextModel } from '../../format/models'
import { SegmentedTabs } from '../../kit'
import { updateConfig } from './api'
import styles from './CreatorStatus.module.css'
import themeStyles from './ThemeControl.module.css'
import { type ThemeMode, useAppearance } from './useAppearance'
import { useSettingsConfig } from './useSettingsConfig'

export function useSettings(syncLanguage: boolean) {
	const { config, setConfig, ready } = useSettingsConfig()
	const { theme, setTheme, clearOptimisticTheme } = useAppearance(
		config,
		syncLanguage,
	)
	const changeTheme = async (next: ThemeMode) => {
		setTheme(next)
		try {
			setConfig(await updateConfig({ theme: next }))
		} catch (error) {
			clearOptimisticTheme()
			throw error
		}
	}
	return {
		config,
		ready,
		canFinishWelcome: ready && Boolean(config),
		theme,
		changeTheme,
		hasModel: hasWorkingTextModel(config),
		acceptConfig: setConfig,
	}
}

export function ThemeControl({
	theme,
	changeTheme,
}: {
	theme: ThemeMode
	changeTheme: (theme: ThemeMode) => Promise<void>
}) {
	const { t } = useTranslation('settings')
	const label = (Icon: typeof Sun, text: string) => (
		<span className={themeStyles.label} title={text}>
			<Icon size={16} strokeWidth={1.8} aria-hidden="true" />
			<span className={themeStyles.accessible}>{text}</span>
		</span>
	)
	return (
		<SegmentedTabs<ThemeMode>
			fullWidth
			ariaLabel={t('主题')}
			value={theme}
			onChange={(value) => void changeTheme(value)}
			items={[
				{ value: 'light', label: label(Sun, t('亮色')) },
				{ value: 'dark', label: label(Moon, t('暗色')) },
				{ value: 'system', label: label(Monitor, t('跟随系统')) },
			]}
		/>
	)
}

export function CreatorStatus({ ready }: { ready: boolean }) {
	const { t } = useTranslation('settings')
	return (
		<div className={styles.creatorStatus} role="status">
			{ready ? t('创作端已就绪') : t('创作端未就绪')}
		</div>
	)
}
