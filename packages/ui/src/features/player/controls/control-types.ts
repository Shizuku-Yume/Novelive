import type { Publication } from '@novelive/creator/contract'
import type { CompiledScene } from '@novelive/format/script'
import type { SentenceRef } from '@novelive/player/contract'
import type { ReactNode } from 'react'
import type { PlayerControlsController } from '../../playback'
import type { PlaybackProject } from '../PlayActions'
import type { ProgressControlsProps } from './ProgressPanel'

export interface ControlChapter {
	chapterId: string
	title: string
	published: boolean
	publication?: Publication
	progress: string
	read: boolean
}

export type ControlScreen =
	| 'menu'
	| 'layers'
	| 'settings'
	| 'title'
	| 'chapters'
	| 'save'
	| 'history'
	| null

export interface PlayerControlsProps extends ProgressControlsProps {
	readOnly?: boolean
	controller?: PlayerControlsController
	surface: HTMLElement | null
	chapters: ControlChapter[]
	currentChapter: {
		workId: string
		chapterId: string
		scenes: readonly CompiledScene[]
	}
	currentSceneId?: string
	onChapter(target: string | SentenceRef): void
	onLibrary(): void
	/** PLY-1：手动挑对目录后提供「记住这个位置」（library.relocate）。 */
	onRelocate?: () => void
	relocating?: boolean
	onEditor(position: SentenceRef): void
	onDraftEnd?: () => void
	project?: PlaybackProject
	waiting?: ControlChapter
	awaitingClick: boolean
	onResume(): void
	workTitle?: string
	/** 工程作品退出时去的地方；安装的作品没有，回书库。 */
	exit?: { label: string; run(): void }
	ended?: boolean
	reread?: boolean
	nextChapter?: ControlChapter
	complete: boolean
	storyLink?: ReactNode
	onReplay(): void
	onOverlayChange?: (active: boolean) => void
	onCloseProducer?: () => void
}
