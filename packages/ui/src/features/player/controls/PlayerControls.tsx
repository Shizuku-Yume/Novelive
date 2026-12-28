import { ChevronLeft } from 'lucide-react'
import { scoped } from '../../../i18n'
import { Button, ScrollArea } from '../../../kit'
import { LayerPicker } from '../PlayActions'
import { ChaptersScreen } from './ChaptersScreen'
import type { PlayerControlsProps } from './control-types'
import './controls.css'
import '../reading-themes.css'
import { DialogueActions } from './Dialogue'
import { EndOverlays } from './EndOverlays'
import { MenuScreen } from './MenuScreen'
import { ProgressPanel } from './ProgressPanel'
import { QuickBar, renderIcon } from './QuickBar'
import { SettingsScreen } from './SettingsScreen'
import { usePlayerControlState } from './usePlayerControlState'

export type { ControlChapter } from './control-types'

const t = scoped('player')

function place({ chapters, controller, currentChapter }: PlayerControlsProps) {
	const position = controller?.frame().position
	if (!position || currentChapter.chapterId !== position.chapterId) return
	const chapter = chapters.findIndex(
		(item) => item.chapterId === position.chapterId,
	)
	const scene = currentChapter.scenes.findIndex(
		(item) => item.scene.id === position.sceneId,
	)
	if (chapter < 0 || scene < 0) return
	const line = currentChapter.scenes[scene].beats
		.filter((beat) => beat.line?.type === 'text')
		.findIndex((beat) => beat.line?.id === position.sentenceId)
	if (line < 0) return
	return t('第 {{chapter}} 章 · 第 {{scene}} 场 · 第 {{line}} 句', {
		chapter: chapter + 1,
		scene: scene + 1,
		line: line + 1,
	})
}

export function PlayerControls(props: PlayerControlsProps) {
	const {
		workId,
		progress,
		history,
		legacySaves,
		onSave,
		onLoad,
		onDelete,
		onRename,
		onHistory,
		onHistoryStep,
		controller,
		chapters,
		onChapter,
		onLibrary,
		onEditor,
		project,
		waiting,
		awaitingClick,
		onResume,
		workTitle,
		exit,
		onRelocate,
		relocating,
		ended = false,
		reread = false,
		nextChapter,
		complete,
		onReplay,
		onCloseProducer,
	} = props
	const state = usePlayerControlState(props)
	const { screen, setScreen, hidden, settings, auto, chapterThumbs, panel } =
		state
	if (screen === 'title') {
		return (
			<section
				ref={panel}
				className="play-reading-preview"
				data-reading-theme={state.readingTheme}
				role="dialog"
				aria-modal="true"
				aria-label={workTitle}
				onKeyDown={(event) => {
					if (event.key === 'Tab') event.preventDefault()
				}}
			>
				<Button
					variant="unstyled"
					className="play-reading-title"
					aria-label={t('返回游玩设置')}
					onClick={() => setScreen('settings')}
				>
					<strong>{workTitle}</strong>
				</Button>
			</section>
		)
	}
	const title =
		screen === 'menu'
			? t('播放菜单')
			: screen === 'settings'
				? t('游玩设置')
				: screen === 'save'
					? t('存读档')
					: screen === 'history'
						? t('回看记录')
						: screen === 'layers'
							? t('选择图层')
							: t('章节选择')
	return (
		<>
			{state.dialogue && (
				<DialogueActions
					dialogue={state.dialogue}
					workId={workId}
					chapters={chapters}
					close={state.clearDialogue}
				/>
			)}
			{!hidden && (
				<EndOverlays
					approval={project?.approval}
					onDraftEnd={props.onDraftEnd}
					waiting={waiting}
					awaitingClick={awaitingClick}
					nextChapter={nextChapter}
					ended={ended}
					reread={reread}
					screen={screen}
					auto={auto}
					skipRead={settings.skipRead}
					onResume={onResume}
					exit={exit}
					onLibrary={onLibrary}
					complete={complete}
					storyLink={props.storyLink}
					onReplay={() => {
						if (complete) state.stopPlayback()
						onReplay()
					}}
				/>
			)}
			{!hidden && !screen && controller && (
				<QuickBar
					complete={complete}
					onCloseProducer={onCloseProducer}
					state={state}
					exit={exit}
					onLibrary={onLibrary}
				/>
			)}
			{screen && (
				<div className="play-controls-backdrop">
					<Button
						variant="unstyled"
						className="play-controls-dismiss"
						tabIndex={-1}
						aria-label={t('关闭菜单')}
						onClick={() => setScreen(null)}
					/>
					<section
						ref={panel}
						className="play-controls-panel"
						data-screen={screen}
						role="dialog"
						aria-modal="true"
						aria-label={title}
						onClick={(event) => event.stopPropagation()}
						onKeyDown={(event) => {
							if (event.key === 'Tab') {
								const nodes = event.currentTarget.querySelectorAll<HTMLElement>(
									'button:not(:disabled, [hidden], [tabindex="-1"]), input:not(:disabled), select:not(:disabled)',
								)
								const first = nodes[0]
								const last = nodes[nodes.length - 1]
								if (event.shiftKey && document.activeElement === first) {
									event.preventDefault()
									last?.focus()
								} else if (!event.shiftKey && document.activeElement === last) {
									event.preventDefault()
									first?.focus()
								}
							}
						}}
					>
						<header className="play-page-header">
							<div className="play-page-context">
								<Button
									variant="unstyled"
									className="play-focus-initial"
									aria-label={t('返回游戏')}
									onClick={() => setScreen(null)}
								>
									{renderIcon(ChevronLeft, 14)}
									{t('播放')}
								</Button>
								<span>
									{[workTitle, place(props)].filter(Boolean).join(' · ')}
								</span>
							</div>
							<h1>{title}</h1>
						</header>
						<ScrollArea
							key={screen}
							className="play-pane"
							viewportClassName="play-pane-content"
						>
							{screen === 'menu' ? (
								<MenuScreen
									state={state}
									project={project}
									controller={controller}
									onEditor={onEditor}
									exit={exit}
									onLibrary={onLibrary}
									onRelocate={onRelocate}
									relocating={relocating}
								/>
							) : screen === 'layers' && project ? (
								<LayerPicker
									project={project}
									closeSheet={() => setScreen(null)}
								/>
							) : screen === 'settings' ? (
								<SettingsScreen state={state} settings={settings} />
							) : screen === 'save' || screen === 'history' ? (
								<ProgressPanel
									view={screen === 'save' && !state.canSave ? 'load' : screen}
									workId={workId}
									progress={progress}
									history={history}
									chapters={chapters}
									legacySaves={legacySaves}
									onSave={onSave}
									onLoad={onLoad}
									onDelete={onDelete}
									onRename={onRename}
									onSlot={(slot, save = screen === 'save') =>
										void state.slotAction(slot, save)
									}
									onHistory={(index) => {
										state.stopPlayback()
										setScreen(null)
										onHistory(index)
									}}
									onHistoryStep={(direction) => {
										state.stopPlayback()
										setScreen(null)
										onHistoryStep(direction)
									}}
								/>
							) : (
								<ChaptersScreen
									chapters={chapters}
									workTitle={workTitle}
									currentChapter={props.currentChapter}
									currentSceneId={props.currentSceneId}
									chapterThumbs={chapterThumbs}
									onChapter={onChapter}
									close={() => setScreen(null)}
								/>
							)}
						</ScrollArea>
					</section>
				</div>
			)}
		</>
	)
}
