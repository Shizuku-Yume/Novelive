import type { CommandOutput } from '@novelive/creator/contract'
import { ChevronRight } from 'lucide-react'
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

/**
 * 工作台页头左侧：章节 › 场景（1/N）单行导航。
 * 场景下拉用剧本里的场景标题，查不到退回「第 N 场」——绝不露出 sceneId。
 */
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
				className="editor-chapter-select"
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
				className="editor-scene-select"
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
			<span className="editor-scene-counter tabular-nums">
				{t('{{index}}/{{count}}', {
					index: sceneIndex + 1,
					count: chapter.scenes.length,
				})}
			</span>
		</div>
	)
}
