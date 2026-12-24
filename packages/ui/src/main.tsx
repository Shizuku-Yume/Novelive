import { Alerts, notificationPath } from './features/alerts'
import { BibleLink, PlayLink } from './features/bible'
import { PackageNotice } from './features/install'
import { StoryLink } from './features/story'
// Global layers first: component modules must come later in the bundle so
// their same-specificity rules (e.g. a menu's opaque background) override the
// base utilities (.glass-panel) instead of being overridden by them.
import './styles/tokens.css'
import './styles/shell.css'
import './styles/base.css'
import type { Novelive } from '@novelive/creator/contract'
import { CircleAlert } from 'lucide-react'
import { StrictMode, useCallback } from 'react'
import { createRoot } from 'react-dom/client'
import { HashRouter, Navigate, useLocation } from 'react-router-dom'
import { ProductionSlot, QueueProvider, queueRoute } from './features/queue'
import { SessionsProvider } from './features/sessions'
import { CreatorStatus, ThemeControl, useSettings } from './features/settings'
import {
	DocumentNav,
	SourceLanding,
	SourceLink,
	SourceProvider,
} from './features/source'
import { Crew } from './features/studio'
import { StylesProvider } from './features/styles'
import { isPlayOnly, welcomeRoute } from './features/welcome'
import type { HumanizedError } from './format/errors'
import { ToastProvider, useToast } from './kit'
import { appRoutes } from './routes/registry'
import {
	ClosePromptModal,
	CreatorSlowNotice,
	markDark,
	markLight,
	TitleBar,
	useUnhandledRejectionNotice,
	V8Shell,
} from './shell'
import { TextMenu } from './TextMenu'
import '@fontsource/hanken-grotesk/400.css'
import '@fontsource/hanken-grotesk/500.css'
import '@fontsource/hanken-grotesk/600.css'
import '@fontsource/manrope/400.css'
import '@fontsource/manrope/600.css'
import '@fontsource/manrope/700.css'
import '@fontsource/noto-sans-sc/chinese-simplified-400.css'
import '@fontsource/noto-sans-sc/chinese-simplified-500.css'
import '@fontsource/noto-sans-sc/chinese-simplified-700.css'
import '@fontsource/noto-sans-tc/chinese-traditional-400.css'
import '@fontsource/noto-sans-tc/chinese-traditional-500.css'
import '@fontsource/noto-sans-tc/chinese-traditional-700.css'
import '@fontsource/noto-sans-jp/japanese-400.css'
import '@fontsource/noto-sans-jp/japanese-500.css'
import '@fontsource/noto-sans-jp/japanese-700.css'

declare global {
	interface Window {
		novelive: Novelive
	}
}

function App() {
	const { pathname, search, state } = useLocation()
	const settings = useSettings(pathname !== welcomeRoute.path)
	const toast = useToast()
	const notify = useCallback(
		(error: HumanizedError) => toast(error.message, CircleAlert),
		[toast],
	)
	useUnhandledRejectionNotice(notify)
	const target = notificationPath(pathname, search)
	const route = appRoutes.find((item) => item.path === pathname)

	const frame = (
		<div className="nl-frame">
			{route?.kind !== 'player' && <TitleBar />}
			<ClosePromptModal />
			<CreatorSlowNotice />
			<CreatorStatus ready={settings.ready} />
			<div className="nl-frame-body">
				{!route ? (
					<Navigate to={target ?? '/'} replace />
				) : route.kind === 'kit' ? (
					<route.Component />
				) : route.kind === 'welcome' ? (
					<route.Component
						ready={settings.canFinishWelcome}
						onConfig={settings.acceptConfig}
						markDark={markDark}
						markLight={markLight}
					/>
				) : (
					<QueueProvider ready={settings.ready}>
						<PackageNotice />
						<SourceProvider>
							<SessionsProvider SourceLink={SourceLink}>
								<V8Shell
									notifications={(close) => <Alerts close={close} />}
									nav={appRoutes.flatMap((item) =>
										'nav' in item ? [item.nav] : [],
									)}
									parent={
										route.kind === 'export' && state?.from === 'studio'
											? '/studio'
											: 'parent' in route
												? route.parent
												: undefined
									}
									slot={(go) => (
										<ProductionSlot onOpen={() => go(queueRoute.path)} />
									)}
									themeControl={
										<ThemeControl
											theme={settings.theme}
											changeTheme={settings.changeTheme}
										/>
									}
									renderWork={(work, _, onChange) => (
										<>
											<Crew key={work.workId} work={work} onChange={onChange} />
											<div data-work-links="">
												<BibleLink />
												<DocumentNav />
												<PlayLink workId={work.workId} />
												<StoryLink workId={work.workId} variant="navigation" />
											</div>
										</>
									)}
									render={({
										go,
										back,
										currentWork,
										selectWork,
										closeWork,
									}) => (
										<SourceLanding>
											{route.kind === 'player' ? (
												<route.Component />
											) : route.kind === 'settings' ? (
												<route.Component
													key={route.path}
													config={settings.config}
													onConfig={settings.acceptConfig}
													selectedWork={currentWork}
													onSelectWork={selectWork}
													go={go}
													back={back}
												/>
											) : route.kind === 'queue' ? (
												<route.Component
													back={back}
													onSelectWork={selectWork}
													go={go}
												/>
											) : route.kind === 'studio' ? (
												<route.Component
													key={currentWork?.workId}
													work={currentWork}
													back={back}
													onSelectWork={selectWork}
												/>
											) : route.kind === 'source' ? (
												<route.Component
													key={currentWork?.workId}
													selectedWork={currentWork}
												/>
											) : (
												<route.Component
													go={go}
													back={back}
													hasModel={settings.hasModel}
													play={isPlayOnly()}
													closeWork={closeWork}
													selectedWork={currentWork}
													onSelectWork={selectWork}
												/>
											)}
										</SourceLanding>
									)}
								/>
							</SessionsProvider>
						</SourceProvider>
					</QueueProvider>
				)}
			</div>
		</div>
	)
	return (
		<StylesProvider
			ready={
				settings.ready &&
				(route?.kind === 'library' ||
					route?.kind === 'styles' ||
					route?.kind === 'style-detail')
			}
		>
			{frame}
		</StylesProvider>
	)
}

const root = document.getElementById('root')
if (root)
	createRoot(root).render(
		<StrictMode>
			<ToastProvider>
				<TextMenu />
				<HashRouter>
					<App />
				</HashRouter>
			</ToastProvider>
		</StrictMode>,
	)
