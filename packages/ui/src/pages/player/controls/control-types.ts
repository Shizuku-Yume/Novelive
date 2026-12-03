import type { SentenceRef } from '../../../../../player/src/contract/playback'
import type { PlayerControlsController } from './controller'
import type { ProgressControlsProps } from './ProgressPanel'

export interface ControlChapter {
	chapterId: string
	title: string
	published: boolean
	progress: string
	read: boolean
}

export type ControlScreen =
	| 'menu'
	| 'settings'
	| 'chapters'
	| 'save'
	| 'load'
	| 'history'
	| null

export interface PlayerControlsProps extends ProgressControlsProps {
	controller?: PlayerControlsController
	surface: HTMLElement | null
	chapters: ControlChapter[]
	onChapter(chapterId: string): void
	onLibrary?: () => void
	/** PLY-1：手动挑对目录后提供「记住这个位置」（library.relocate）。 */
	onRelocate?: () => void
	relocating?: boolean
	onEditor(position: SentenceRef): void
	editorLinked: boolean
	waiting?: ControlChapter
	awaitingClick: boolean
	onResume(): void
	workTitle?: string
	onWorkPage?: () => void
	ended?: boolean
	reread?: boolean
	nextChapter?: ControlChapter
	onReplayChapter?: () => void
	onOverlayChange?: (active: boolean) => void
}
