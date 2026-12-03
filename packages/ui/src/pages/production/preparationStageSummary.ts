import { msg, scoped } from '../../i18n'

const t = scoped('production')

/**
 * The running preparation stage formatted for queue surfaces (sidebar,
 * queue drawer, library card). Structured counters cross the wire — never
 * a pre-built server string — so every consumer formats in the active
 * locale through this one helper.
 */
export const queuePreparationStageName: Record<
	'preview' | 'synthesis' | 'screening' | 'candidates',
	string
> = {
	preview: msg('章节预读'),
	synthesis: msg('整理设定集'),
	screening: msg('插图筛选'),
	candidates: msg('主视觉候选'),
}

export function formatActivePreparationStage(stage: {
	id: 'preview' | 'synthesis' | 'screening' | 'candidates'
	done: number
	total: number
}): string {
	return t('{{stage}} {{done}} / {{total}}', {
		stage: t(queuePreparationStageName[stage.id]),
		done: stage.done,
		total: stage.total,
	})
}
