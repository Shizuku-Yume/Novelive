import type { CommandOutput } from '@novelive/creator/contract'

type Scope = CommandOutput<'workflow.stage.preview'>

import { useState } from 'react'
import { useTranslation } from 'react-i18next'
import { Button, ImpactList, SegmentedTabs } from '../../kit'
import type { ReviewDraft, ReviewProps } from './api'
import s from './Review.module.css'

export type ImpactChoice = 'restart_new' | 'finish_old'

export function Impact({
	draft,
	scope,
	data,
	done,
	inlineActions = true,
	choice: controlledChoice,
	onChoiceChange,
}: {
	draft: ReviewDraft
	scope: Scope
	data: ReviewProps['data']
	done: () => void
	inlineActions?: boolean
	choice?: ImpactChoice
	onChoiceChange?: (next: ImpactChoice) => void
}) {
	const { t } = useTranslation('review')
	const [localChoice, setLocalChoice] = useState<ImpactChoice>('finish_old')
	const choice = controlledChoice ?? localChoice
	const choose = onChoiceChange ?? setLocalChoice
	const visual = !!draft.content?.visual
	const affected = scope.affectedTasks.length > 0
	const apply = (redraw: boolean) =>
		void draft.run(async () => {
			await draft.submit(redraw, affected ? choice : undefined)
			done()
		})
	const ids = Array.from(
		new Set([...scope.targets.map((row) => row.actualId), ...scope.assetIds]),
	)
	const labels: Record<string, string> = {
		character: t('角色立绘'),
		expression: t('表情'),
		cg: t('插画'),
		location: t('背景'),
		variant: t('变体'),
		style: t('画风'),
	}
	return (
		<div className={s.stack}>
			{draft.content?.outline && <h3>{t('影响范围')}</h3>}
			<ImpactList
				tone={draft.content?.outline ? 'raised' : 'sunken'}
				testId="impact"
				heading={draft.content?.outline ? undefined : t('影响范围')}
				summary={t('改动 {{edits}} 项，涉及 {{count}} 张图片', {
					edits: scope.diff.length,
					count: scope.assetIds.length,
				})}
				items={ids.map((id, i) => {
					const chapter = data.shape.chapters.find((x) => x.chapterId === id)
					const asset = data.book.assets.find((x) => x.assetId === id)
					const owner = data.book.bible.character.find((x) =>
						id.startsWith(x.id + '/'),
					)
					const site = data.book.bible.location.find((x) =>
						id.startsWith(x.id + '/'),
					)
					const usage = scope.sharedUses.find((x) => x.assetId === id)?.uses
					const newTitle = draft.content?.outline?.changes?.find(
						(c) => c.kind === 'split' && c.newChapterId === id,
					)
					return {
						id,
						title:
							chapter?.title ??
							(newTitle?.kind === 'split'
								? newTitle.title
								: [
										owner?.name ?? site?.name,
										labels[asset?.kind ?? ''] ?? t('关联内容'),
										i + 1,
									]
										.filter(Boolean)
										.join(' · ')),
						detail: usage?.length
							? t('另有 {{count}} 处共用', { count: usage.length })
							: chapter?.published
								? t('已发布')
								: undefined,
					}
				})}
				empty={t('保留已有画面与发布')}
			/>
			{affected && (
				<SegmentedTabs
					value={choice}
					items={[
						{ value: 'finish_old', label: t('让当前任务完成') },
						{ value: 'restart_new', label: t('按新依据重启') },
					]}
					onChange={choose}
				/>
			)}
			{inlineActions && (
				<div className={s.lineup}>
					<Button
						variant="primary"
						disabled={draft.busy || !scope.diff.length}
						onClick={() => apply(false)}
					>
						{visual ? t('只采用新依据，保留现有画面') : t('应用修改')}
					</Button>
					{visual && (
						<Button
							disabled={draft.busy || !scope.assetIds.length}
							onClick={() => apply(true)}
						>
							{t('重画列出范围')}
						</Button>
					)}
				</div>
			)}
		</div>
	)
}
