import en_alerts from './en/alerts.json'
import en_assets from './en/assets.json'
import en_bible from './en/bible.json'
import en_candidates from './en/candidates.json'
import en_create from './en/create.json'
import en_format from './en/format.json'
import en_hooks from './en/hooks.json'
import en_install from './en/install.json'
import en_kit from './en/kit.json'
import en_library from './en/library.json'
import en_main from './en/main.json'
import en_player from './en/player.json'
import en_queue from './en/queue.json'
import en_review from './en/review.json'
import en_rework from './en/rework.json'
import en_script from './en/script.json'
import en_series from './en/series.json'
import en_sessions from './en/sessions.json'
import en_settings from './en/settings.json'
import en_share from './en/share.json'
import en_shell from './en/shell.json'
import en_source from './en/source.json'
import en_story from './en/story.json'
import en_studio from './en/studio.json'
import en_styles from './en/styles.json'
import en_usage from './en/usage.json'
import en_welcome from './en/welcome.json'
import en_writer from './en/writer.json'
import ja_alerts from './ja/alerts.json'
import ja_assets from './ja/assets.json'
import ja_bible from './ja/bible.json'
import ja_candidates from './ja/candidates.json'
import ja_create from './ja/create.json'
import ja_format from './ja/format.json'
import ja_hooks from './ja/hooks.json'
import ja_install from './ja/install.json'
import ja_kit from './ja/kit.json'
import ja_library from './ja/library.json'
import ja_main from './ja/main.json'
import ja_player from './ja/player.json'
import ja_queue from './ja/queue.json'
import ja_review from './ja/review.json'
import ja_rework from './ja/rework.json'
import ja_script from './ja/script.json'
import ja_series from './ja/series.json'
import ja_sessions from './ja/sessions.json'
import ja_settings from './ja/settings.json'
import ja_share from './ja/share.json'
import ja_shell from './ja/shell.json'
import ja_source from './ja/source.json'
import ja_story from './ja/story.json'
import ja_studio from './ja/studio.json'
import ja_styles from './ja/styles.json'
import ja_usage from './ja/usage.json'
import ja_welcome from './ja/welcome.json'
import ja_writer from './ja/writer.json'
import zhCN_alerts from './zh-CN/alerts.json'
import zhCN_assets from './zh-CN/assets.json'
import zhCN_bible from './zh-CN/bible.json'
import zhCN_candidates from './zh-CN/candidates.json'
import zhCN_create from './zh-CN/create.json'
import zhCN_format from './zh-CN/format.json'
import zhCN_hooks from './zh-CN/hooks.json'
import zhCN_install from './zh-CN/install.json'
import zhCN_kit from './zh-CN/kit.json'
import zhCN_library from './zh-CN/library.json'
import zhCN_main from './zh-CN/main.json'
import zhCN_player from './zh-CN/player.json'
import zhCN_queue from './zh-CN/queue.json'
import zhCN_review from './zh-CN/review.json'
import zhCN_rework from './zh-CN/rework.json'
import zhCN_script from './zh-CN/script.json'
import zhCN_series from './zh-CN/series.json'
import zhCN_sessions from './zh-CN/sessions.json'
import zhCN_settings from './zh-CN/settings.json'
import zhCN_share from './zh-CN/share.json'
import zhCN_shell from './zh-CN/shell.json'
import zhCN_source from './zh-CN/source.json'
import zhCN_story from './zh-CN/story.json'
import zhCN_studio from './zh-CN/studio.json'
import zhCN_styles from './zh-CN/styles.json'
import zhCN_usage from './zh-CN/usage.json'
import zhCN_welcome from './zh-CN/welcome.json'
import zhCN_writer from './zh-CN/writer.json'
import zhTW_alerts from './zh-TW/alerts.json'
import zhTW_assets from './zh-TW/assets.json'
import zhTW_bible from './zh-TW/bible.json'
import zhTW_candidates from './zh-TW/candidates.json'
import zhTW_create from './zh-TW/create.json'
import zhTW_format from './zh-TW/format.json'
import zhTW_hooks from './zh-TW/hooks.json'
import zhTW_install from './zh-TW/install.json'
import zhTW_kit from './zh-TW/kit.json'
import zhTW_library from './zh-TW/library.json'
import zhTW_main from './zh-TW/main.json'
import zhTW_player from './zh-TW/player.json'
import zhTW_queue from './zh-TW/queue.json'
import zhTW_review from './zh-TW/review.json'
import zhTW_rework from './zh-TW/rework.json'
import zhTW_script from './zh-TW/script.json'
import zhTW_series from './zh-TW/series.json'
import zhTW_sessions from './zh-TW/sessions.json'
import zhTW_settings from './zh-TW/settings.json'
import zhTW_share from './zh-TW/share.json'
import zhTW_shell from './zh-TW/shell.json'
import zhTW_source from './zh-TW/source.json'
import zhTW_story from './zh-TW/story.json'
import zhTW_studio from './zh-TW/studio.json'
import zhTW_styles from './zh-TW/styles.json'
import zhTW_usage from './zh-TW/usage.json'
import zhTW_welcome from './zh-TW/welcome.json'
import zhTW_writer from './zh-TW/writer.json'

export const locales = ['zh-CN', 'zh-TW', 'en', 'ja'] as const
export type Locale = (typeof locales)[number]

type Catalog = Record<string, string>

const catalogs = [
	[
		'bible',
		{ 'zh-CN': zhCN_bible, 'zh-TW': zhTW_bible, en: en_bible, ja: ja_bible },
	],
	[
		'player',
		{
			'zh-CN': zhCN_player,
			'zh-TW': zhTW_player,
			en: en_player,
			ja: ja_player,
		},
	],
	[
		'alerts',
		{
			'zh-CN': zhCN_alerts,
			'zh-TW': zhTW_alerts,
			en: en_alerts,
			ja: ja_alerts,
		},
	],
	[
		'share',
		{ 'zh-CN': zhCN_share, 'zh-TW': zhTW_share, en: en_share, ja: ja_share },
	],
	[
		'usage',
		{ 'zh-CN': zhCN_usage, 'zh-TW': zhTW_usage, en: en_usage, ja: ja_usage },
	],
	[
		'styles',
		{
			'zh-CN': zhCN_styles,
			'zh-TW': zhTW_styles,
			en: en_styles,
			ja: ja_styles,
		},
	],

	[
		'assets',
		{
			'zh-CN': zhCN_assets,
			'zh-TW': zhTW_assets,
			en: en_assets,
			ja: ja_assets,
		},
	],
	[
		'candidates',
		{
			'zh-CN': zhCN_candidates,
			'zh-TW': zhTW_candidates,
			en: en_candidates,
			ja: ja_candidates,
		},
	],
	[
		'rework',
		{
			'zh-CN': zhCN_rework,
			'zh-TW': zhTW_rework,
			en: en_rework,
			ja: ja_rework,
		},
	],
	[
		'review',
		{
			'zh-CN': zhCN_review,
			'zh-TW': zhTW_review,
			en: en_review,
			ja: ja_review,
		},
	],
	[
		'script',
		{
			'zh-CN': zhCN_script,
			'zh-TW': zhTW_script,
			en: en_script,
			ja: ja_script,
		},
	],
	[
		'source',
		{
			'zh-CN': zhCN_source,
			'zh-TW': zhTW_source,
			en: en_source,
			ja: ja_source,
		},
	],
	[
		'series',
		{
			'zh-CN': zhCN_series,
			'zh-TW': zhTW_series,
			en: en_series,
			ja: ja_series,
		},
	],
	[
		'install',
		{
			'zh-CN': zhCN_install,
			'zh-TW': zhTW_install,
			en: en_install,
			ja: ja_install,
		},
	],
	[
		'create',
		{
			'zh-CN': zhCN_create,
			'zh-TW': zhTW_create,
			en: en_create,
			ja: ja_create,
		},
	],
	[
		'format',
		{
			'zh-CN': zhCN_format,
			'zh-TW': zhTW_format,
			en: en_format,
			ja: ja_format,
		},
	],
	[
		'hooks',
		{ 'zh-CN': zhCN_hooks, 'zh-TW': zhTW_hooks, en: en_hooks, ja: ja_hooks },
	],
	['kit', { 'zh-CN': zhCN_kit, 'zh-TW': zhTW_kit, en: en_kit, ja: ja_kit }],
	[
		'main',
		{ 'zh-CN': zhCN_main, 'zh-TW': zhTW_main, en: en_main, ja: ja_main },
	],
	[
		'library',
		{
			'zh-CN': zhCN_library,
			'zh-TW': zhTW_library,
			en: en_library,
			ja: ja_library,
		},
	],
	[
		'queue',
		{ 'zh-CN': zhCN_queue, 'zh-TW': zhTW_queue, en: en_queue, ja: ja_queue },
	],
	[
		'sessions',
		{
			'zh-CN': zhCN_sessions,
			'zh-TW': zhTW_sessions,
			en: en_sessions,
			ja: ja_sessions,
		},
	],
	[
		'settings',
		{
			'zh-CN': zhCN_settings,
			'zh-TW': zhTW_settings,
			en: en_settings,
			ja: ja_settings,
		},
	],
	[
		'story',
		{
			'zh-CN': zhCN_story,
			'zh-TW': zhTW_story,
			en: en_story,
			ja: ja_story,
		},
	],
	[
		'studio',
		{
			'zh-CN': zhCN_studio,
			'zh-TW': zhTW_studio,
			en: en_studio,
			ja: ja_studio,
		},
	],
	[
		'welcome',
		{
			'zh-CN': zhCN_welcome,
			'zh-TW': zhTW_welcome,
			en: en_welcome,
			ja: ja_welcome,
		},
	],
	[
		'shell',
		{ 'zh-CN': zhCN_shell, 'zh-TW': zhTW_shell, en: en_shell, ja: ja_shell },
	],
	[
		'writer',
		{
			'zh-CN': zhCN_writer,
			'zh-TW': zhTW_writer,
			en: en_writer,
			ja: ja_writer,
		},
	],
] as const satisfies readonly (readonly [string, Record<Locale, Catalog>])[]

export const namespaces = catalogs.map(([namespace]) => namespace)
export const resources = Object.fromEntries(
	locales.map((locale) => [
		locale,
		Object.fromEntries(
			catalogs.map(([namespace, translations]) => [
				namespace,
				translations[locale],
			]),
		),
	]),
)
