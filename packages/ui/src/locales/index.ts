import en_agent from './en/agent.json'
import en_bible from './en/bible.json'
import en_components from './en/components.json'
import en_confirm from './en/confirm.json'
import en_editor from './en/editor.json'
import en_format from './en/format.json'
import en_import from './en/import.json'
import en_library from './en/library.json'
import en_main from './en/main.json'
import en_player from './en/player.json'
import en_production from './en/production.json'
import en_runs from './en/runs.json'
import en_settings from './en/settings.json'
import en_shell from './en/shell.json'
import en_styles from './en/styles.json'
import en_usage from './en/usage.json'
import en_visual from './en/visual.json'
import en_welcome from './en/welcome.json'
import en_work from './en/work.json'
import ja_agent from './ja/agent.json'
import ja_bible from './ja/bible.json'
import ja_components from './ja/components.json'
import ja_confirm from './ja/confirm.json'
import ja_editor from './ja/editor.json'
import ja_format from './ja/format.json'
import ja_import from './ja/import.json'
import ja_library from './ja/library.json'
import ja_main from './ja/main.json'
import ja_player from './ja/player.json'
import ja_production from './ja/production.json'
import ja_runs from './ja/runs.json'
import ja_settings from './ja/settings.json'
import ja_shell from './ja/shell.json'
import ja_styles from './ja/styles.json'
import ja_usage from './ja/usage.json'
import ja_visual from './ja/visual.json'
import ja_welcome from './ja/welcome.json'
import ja_work from './ja/work.json'
import zhCN_agent from './zh-CN/agent.json'
import zhCN_bible from './zh-CN/bible.json'
import zhCN_components from './zh-CN/components.json'
import zhCN_confirm from './zh-CN/confirm.json'
import zhCN_editor from './zh-CN/editor.json'
import zhCN_format from './zh-CN/format.json'
import zhCN_import from './zh-CN/import.json'
import zhCN_library from './zh-CN/library.json'
import zhCN_main from './zh-CN/main.json'
import zhCN_player from './zh-CN/player.json'
import zhCN_production from './zh-CN/production.json'
import zhCN_runs from './zh-CN/runs.json'
import zhCN_settings from './zh-CN/settings.json'
import zhCN_shell from './zh-CN/shell.json'
import zhCN_styles from './zh-CN/styles.json'
import zhCN_usage from './zh-CN/usage.json'
import zhCN_visual from './zh-CN/visual.json'
import zhCN_welcome from './zh-CN/welcome.json'
import zhCN_work from './zh-CN/work.json'
import zhTW_agent from './zh-TW/agent.json'
import zhTW_bible from './zh-TW/bible.json'
import zhTW_components from './zh-TW/components.json'
import zhTW_confirm from './zh-TW/confirm.json'
import zhTW_editor from './zh-TW/editor.json'
import zhTW_format from './zh-TW/format.json'
import zhTW_import from './zh-TW/import.json'
import zhTW_library from './zh-TW/library.json'
import zhTW_main from './zh-TW/main.json'
import zhTW_player from './zh-TW/player.json'
import zhTW_production from './zh-TW/production.json'
import zhTW_runs from './zh-TW/runs.json'
import zhTW_settings from './zh-TW/settings.json'
import zhTW_shell from './zh-TW/shell.json'
import zhTW_styles from './zh-TW/styles.json'
import zhTW_usage from './zh-TW/usage.json'
import zhTW_visual from './zh-TW/visual.json'
import zhTW_welcome from './zh-TW/welcome.json'
import zhTW_work from './zh-TW/work.json'

export const locales = ['zh-CN', 'zh-TW', 'en', 'ja'] as const
export type Locale = (typeof locales)[number]
export const namespaces = [
	'agent',
	'bible',
	'components',
	'confirm',
	'editor',
	'format',
	'import',
	'library',
	'main',
	'player',
	'production',
	'runs',
	'settings',
	'shell',
	'styles',
	'usage',
	'visual',
	'welcome',
	'work',
] as const

export const resources = {
	'zh-CN': {
		agent: zhCN_agent,
		bible: zhCN_bible,
		components: zhCN_components,
		confirm: zhCN_confirm,
		editor: zhCN_editor,
		format: zhCN_format,
		import: zhCN_import,
		library: zhCN_library,
		main: zhCN_main,
		player: zhCN_player,
		production: zhCN_production,
		runs: zhCN_runs,
		settings: zhCN_settings,
		shell: zhCN_shell,
		styles: zhCN_styles,
		usage: zhCN_usage,
		visual: zhCN_visual,
		welcome: zhCN_welcome,
		work: zhCN_work,
	},
	'zh-TW': {
		agent: zhTW_agent,
		bible: zhTW_bible,
		components: zhTW_components,
		confirm: zhTW_confirm,
		editor: zhTW_editor,
		format: zhTW_format,
		import: zhTW_import,
		library: zhTW_library,
		main: zhTW_main,
		player: zhTW_player,
		production: zhTW_production,
		runs: zhTW_runs,
		settings: zhTW_settings,
		shell: zhTW_shell,
		styles: zhTW_styles,
		usage: zhTW_usage,
		visual: zhTW_visual,
		welcome: zhTW_welcome,
		work: zhTW_work,
	},
	en: {
		agent: en_agent,
		bible: en_bible,
		components: en_components,
		confirm: en_confirm,
		editor: en_editor,
		format: en_format,
		import: en_import,
		library: en_library,
		main: en_main,
		player: en_player,
		production: en_production,
		runs: en_runs,
		settings: en_settings,
		shell: en_shell,
		styles: en_styles,
		usage: en_usage,
		visual: en_visual,
		welcome: en_welcome,
		work: en_work,
	},
	ja: {
		agent: ja_agent,
		bible: ja_bible,
		components: ja_components,
		confirm: ja_confirm,
		editor: ja_editor,
		format: ja_format,
		import: ja_import,
		library: ja_library,
		main: ja_main,
		player: ja_player,
		production: ja_production,
		runs: ja_runs,
		settings: ja_settings,
		shell: ja_shell,
		styles: ja_styles,
		usage: ja_usage,
		visual: ja_visual,
		welcome: ja_welcome,
		work: ja_work,
	},
}
