import type { ProductionSnapshot } from '@novelive/creator/contract'
import { memo } from 'react'
import { ChapterStatusMark, Tooltip } from '../../components'
import { formatErrorText, humanizeError } from '../../format/errors'
import { msg, scoped } from '../../i18n'

const t = scoped('production')

type Chapter = ProductionSnapshot['chapters'][number]
export const stepName = {
	write: msg('写剧本'),
	review: msg('审稿'),
	stage: msg('演出'),
	draw: msg('出图'),
}
export const steps = Object.keys(stepName) as (keyof typeof stepName)[]

/**
 * 章节制作进度：出图步用真实图片计数（imagesDone/imagesTotal），
 * 其余单次运行的步用已完成的步序数表达位置——单步进行中
 * 没有可据实的内部进度，按步完成数绘制而不是伪造半步。
 */
export function stepProgress(chapter: Chapter) {
	if (chapter.status === 'published') return 1
	if (chapter.status !== 'producing') return 0
	const doneSteps = steps.indexOf(chapter.step)
	if (
		chapter.step === 'draw' &&
		chapter.imagesTotal !== undefined &&
		chapter.imagesTotal > 0 &&
		chapter.imagesDone !== undefined
	)
		return (
			(doneSteps + Math.min(1, chapter.imagesDone / chapter.imagesTotal)) /
			steps.length
		)
	return doneSteps / steps.length
}

/** 出图步的实时计数文案「出图 5/23」；其他步或计数缺失时返回 undefined。 */
export function drawProgressText(chapter: Chapter): string | undefined {
	if (chapter.status !== 'producing' || chapter.step !== 'draw')
		return undefined
	if (chapter.imagesTotal === undefined || chapter.imagesDone === undefined)
		return undefined
	return t('出图 {{done}} / {{total}}', {
		done: chapter.imagesDone,
		total: chapter.imagesTotal,
	})
}

/** 章状态标记：复用控件库 ChapterStatusMark；「需要处理」原因放进 Tooltip，不占用行内空间。
    memo 后挂在快照行引用上：章节对象没变时连这个小叶子也不重渲染。 */
export const ChapterState = memo(function ChapterState({
	chapter,
}: {
	chapter: Chapter
}) {
	if (chapter.issue)
		return (
			<Tooltip text={formatErrorText(humanizeError(chapter.issue))}>
				<span style={{ display: 'inline-flex' }}>
					<ChapterStatusMark status={chapter.status} attention />
				</span>
			</Tooltip>
		)
	return <ChapterStatusMark status={chapter.status} />
})
