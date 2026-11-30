import type { CommandOutput } from '@novelive/creator/contract'
import { MarkProposalBanner } from './MarkProposalBanner'


type Opening = CommandOutput<'editor.open'>
type Chapter = Opening['chapter']
type EditTarget = {
	workId: string
	chapterId: string
	editorId: string
	expectedRevision: string
}

export interface MarkBannerListProps {
	chapter: Chapter
	target: EditTarget | undefined
	workId: string
	editorId: string | undefined
	disabled: boolean
	run(action: () => Promise<void>): Promise<void>
	accept(next: Chapter): void
	setOpening(
		value:
			| Opening
			| undefined
			| ((value: Opening | undefined) => Opening | undefined),
	): void
}

export function MarkBannerList({
	chapter,
	target,
	workId,
	editorId,
	disabled,
	run,
	accept,
	setOpening,
}: MarkBannerListProps) {
	if (!chapter.markSuggestions.length) return null
	return (
		<div className="editor-banners">
			{chapter.markSuggestions.map((mark) => (
				<MarkProposalBanner
					key={mark.id}
					mark={mark}
					disabled={disabled}
					onReject={() =>
						void run(async () => {
							if (!target) return
							const resolved = await window.novelive.call(
								'editor.resolveMark',
								{
									...target,
									suggestionId: mark.id,
									decision: 'reject',
								},
							).promise
							accept(resolved)
						})
					}
					onAccept={() =>
						void run(async () => {
							if (!target) return
							const resolved = await window.novelive.call(
								'editor.resolveMark',
								{
									...target,
									suggestionId: mark.id,
									decision: 'accept',
								},
							).promise
							const fresh = await window.novelive.call('editor.snapshot', {
								workId,
								chapterId: target.chapterId,
								editorId,
							}).promise
							setOpening((value) =>
								value
									? {
											...value,
											settings: fresh.settings,
											settingsRevision: fresh.settingsRevision,
										}
									: value,
							)
							accept(resolved)
						})
					}
				/>
			))}
		</div>
	)
}
