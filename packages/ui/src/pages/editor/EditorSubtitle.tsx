import type { CommandOutput } from '@novelive/creator/contract'
import { ChevronRight, Info } from 'lucide-react'
import { Tooltip } from '../../components/Extended'
import { CompactSelect } from '../../components/Form'
import { formatChapterLabel, formatSceneLabel } from '../../format/chapter'
import { scoped } from '../../i18n'

const t = scoped('editor')

type Chapter = CommandOutput<'editor.open'>['chapter']

export interface EditorSubtitleProps {
	chapter: Chapter
	chapterId: string | undefined
	chapters: { chapterId: string; index: number; title?: string }[]
	sceneIndex: number
	busy: boolean
	dirty: boolean
	onChooseChapter(value: string): void
	onChooseScene(index: number): void
}

export function EditorSubtitle({
	chapter,
	chapterId,
	chapters,
	sceneIndex,
	busy,
	dirty,
	onChooseChapter,
	onChooseScene,
}: EditorSubtitleProps) {
	return (
		<div className="editor-subtitle">
			<CompactSelect
				aria-label={t('章节')}
				value={chapterId ?? ''}
				disabled={busy || dirty}
				onChange={onChooseChapter}
				options={chapters.map((item) => ({
					value: item.chapterId,
					label: formatChapterLabel({
						index: item.index || undefined,
						title: item.title,
					}),
				}))}
			/>
			<ChevronRight
				aria-hidden="true"
				className="editor-subtitle-separator"
				size={14}
				strokeWidth={1.8}
			/>
			<CompactSelect
				aria-label={t('场景')}
				value={String(sceneIndex)}
				disabled={busy}
				onChange={(v) => onChooseScene(Number(v))}
				options={chapter.scenes.map((item, index) => ({
					value: String(index),
					label:
						item.nvs.match(/^scene (.+)/m)?.[1]?.trim() ||
						formatSceneLabel(index + 1),
				}))}
			/>
			<Tooltip text={t('只列已发布的章节')}>
				<Info
					aria-hidden="true"
					size={15}
					strokeWidth={1.8}
					className="editor-info-icon"
				/>
			</Tooltip>
		</div>
	)
}
