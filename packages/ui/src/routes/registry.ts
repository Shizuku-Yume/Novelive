import { KitGallery } from '../dev/KitGallery'
import { AlertTarget } from '../features/alerts'
import { Assets } from '../features/assets'
import { Bible } from '../features/bible'
import { Create } from '../features/create'
import { Install } from '../features/install'
import { libraryRoute } from '../features/library'
import { PlayerPage } from '../features/player'
import { queueRoute } from '../features/queue'
import { Review } from '../features/review'
import { Rework } from '../features/rework'
import { Script } from '../features/script'
import { Series } from '../features/series'
import { SettingsPage, settingsRoute } from '../features/settings'
import { Share } from '../features/share'
import { Source } from '../features/source'
import { StoryPage } from '../features/story'
import { studioRoute } from '../features/studio'
import { StyleDetail, stylesRoute } from '../features/styles'
import { usageRoute } from '../features/usage'
import { welcomeRoute } from '../features/welcome'

const registered = [
	{ path: '/player', kind: 'player', parent: '/', Component: PlayerPage },
	{ path: '/story', kind: 'player', parent: '/', Component: StoryPage },
	{ path: '/bible', kind: 'bible', parent: '/studio', Component: Bible },
	{ path: '/assets', kind: 'assets', parent: '/studio', Component: Assets },
	{ path: '/redraw', kind: 'redraw', parent: '/studio', Component: Rework },
	{
		path: '/review/import',
		kind: 'review',
		parent: '/studio',
		Component: Review,
	},
	{
		path: '/review/outline',
		kind: 'review',
		parent: '/studio',
		Component: Review,
	},
	{
		path: '/review/illustrations',
		kind: 'review',
		parent: '/studio',
		Component: Review,
	},
	{
		path: '/review/style',
		kind: 'review',
		parent: '/studio',
		Component: Review,
	},
	{
		path: '/review/characters',
		kind: 'review',
		parent: '/studio',
		Component: Review,
	},

	{ path: '/source', parent: '/studio', kind: 'source', Component: Source },
	{ path: '/script', parent: '/studio', kind: 'script', Component: Script },
	{ path: '/create', parent: '/', kind: 'create', Component: Create },
	{ path: '/install', parent: '/', kind: 'install', Component: Install },
	{ path: '/series', parent: '/', kind: 'series', Component: Series },
	{
		path: '/settings/models',
		parent: '/',
		kind: 'settings',
		Component: SettingsPage,
	},
	{
		path: '/settings/writer',
		parent: '/settings',
		kind: 'settings',
		Component: SettingsPage,
	},
	{
		path: '/work-settings',
		parent: '/studio',
		kind: 'settings',
		Component: SettingsPage,
	},
	{ ...libraryRoute, kind: 'library' },
	{ ...stylesRoute, kind: 'styles' },
	{ ...usageRoute, kind: 'usage' },
	{
		path: '/styles/detail',
		kind: 'style-detail',
		parent: '/styles',
		Component: StyleDetail,
	},
	{ path: '/export', kind: 'export', parent: '/', Component: Share },
	{
		path: '/notification',
		kind: 'notification',
		parent: '/',
		Component: AlertTarget,
	},
	{ ...settingsRoute, kind: 'settings' },
	{ ...studioRoute, kind: 'studio' },
	{ ...queueRoute, kind: 'queue' },
	{ ...welcomeRoute, kind: 'welcome' },
	{ path: '/__dev/kit', Component: KitGallery, kind: 'kit' },
] as const

type RegisteredPath = (typeof registered)[number]['path']
export const appRoutes = registered satisfies readonly {
	path: RegisteredPath
	parent?: RegisteredPath
}[]
