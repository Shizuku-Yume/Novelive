import type { SessionEntryDto } from '@novelive/creator/contract'
import { i18n, msg, scoped } from '../../i18n'
import { toolDiagnostic } from './failureDisplay'

type Result = NonNullable<SessionEntryDto['activity']>
type Row = Result['rows'][number]
const t = scoped('sessions')

// Only labels marked by the tool projection are catalog keys. A chapter title,
// excerpt or user-provided name identical to a label is still user content.
const labels = new Set([
	msg('方法'),
	msg('虚构示例'),
	msg('自检'),
	msg('替换失败'),
	msg('没有找到'),
	msg('游玩仍为旧版'),
	msg('已记入术语表'),
	msg('演出重点'),
	msg('待绘制'),
	msg('同义表情合并'),
	msg('照旧图画的'),
	msg('缺少画面'),
	msg('提议新增规则'),
	msg('提议修改规则'),
	msg('提议启用规则'),
	msg('提议停用规则'),
	msg('提议移除规则'),
])
const fixed = (text: string) => (labels.has(text) ? t(text) : text)

export function activityTitle({
	title,
	outcome,
	rows,
	publication,
}: Pick<Result, 'title' | 'outcome' | 'rows' | 'publication'>) {
	switch (outcome) {
		case 'rule_proposal':
			return fixed(title)
		case 'waiting_confirmation':
			return t('等待创作者确认')
		case 'order_unchanged':
			return t('章节顺序未改动')
		case 'craft':
			return `${t('查阅创作方法')} · ${title.slice(title.indexOf(' · ') + 3)}`
		case 'staging': {
			const failed = rows.some((r) => r.copy === 'scene_failed')
			const changed = rows.some((r) => r.copy === 'scene_changed')
			const status = failed
				? changed
					? t('部分场景已更新')
					: t('场景更新失败')
				: changed
					? t('编排分镜')
					: t('场景未变化')
			return `${status} · ${title.slice(title.indexOf(' · ') + 3)}`
		}
		case 'bible_unchanged':
		case 'bible_batch': {
			const collection = title.slice(title.indexOf(' · ') + 3)
			const subject =
				collection === msg('术语表')
					? t('术语表')
					: t(collection, { ns: 'bible' })
			if (outcome === 'bible_unchanged')
				return `${subject} · ${t('设定未改动')}`
			let saved = 0,
				unchanged = 0,
				failed = 0
			for (const row of rows) {
				if (row.copy === 'item_saved') saved++
				if (row.copy === 'item_unchanged') unchanged++
				if (row.copy === 'item_failed') failed++
			}
			return `${subject} · ${t('更新 {{saved}} 条，未改动 {{unchanged}} 条，失败 {{failed}} 条', { saved, unchanged, failed })}`
		}
		case 'adoption_failed':
		case 'inspection_failed':
			return failure(title)
		case 'candidate':
			return t('候选图 · {{name}}', { name: rows[0].label })
		case 'unchanged':
			// Older activities only recorded the explanation in their summary.
			return title
		case 'already_in_use':
			return t('「{{name}}」正在使用这张图，未改动。', { name: rows[0].label })
		case 'no_longer_pending':
			return t('「{{name}}」的这张图已不在待选列表中，未改动。', {
				name: rows[0].label,
			})
		case 'no_pending':
			return t('「{{name}}」没有待选的候选图，未改动。', {
				name: rows[0].label,
			})
		case 'stale_candidate':
			return t('「{{name}}」的素材已变更，未采用旧候选。', {
				name: rows[0].label,
			})
		case 'already_decided':
			return t('「{{name}}」已有处理决定，本次未改动。', {
				name: rows[0].label,
			})
		case 'discarded':
		case 'adopted': {
			if (i18n.language === 'zh-CN' && outcome !== 'discarded') return title
			const name = rows[0].label
			if (outcome === 'discarded')
				return t('已放弃「{{name}}」的候选图，当前图片未变。', { name })
			if (!publication) return t('已采用「{{name}}」', { name })
			if (!publication.affected)
				return t('已采用「{{name}}」，尚无场景使用这张图。', { name })
			return t(
				'已采用「{{name}}」，游玩版已更新 {{updated}} / {{affected}} 章。',
				{ name, ...publication },
			)
		}
		default:
			return rows[0]?.copy === 'same_text'
				? `${t('写法相同，未改动')} · ${title}`
				: title
	}
}

export function activityRow(
	row: Row,
	outcome?: Result['outcome'],
	index = 0,
): Row {
	const { label, value, count } = row
	if (!index && outcome === 'order_unchanged')
		return { label: t('目录已经是指定顺序，没有改动。') }
	if (!index && (outcome === 'bible_batch' || outcome === 'bible_unchanged')) {
		return {
			label: t(label, { ns: 'bible' }),
			value: outcome === 'bible_unchanged' ? value : undefined,
		}
	}
	switch (row.copy) {
		case 'label':
			return { ...row, label: fixed(label) }
		case 'approval':
			return { ...row, label: t('审批状态'), value: value && t(value) }
		case 'same_text':
			return {
				...row,
				label: t('写法相同，未改动'),
				value: t('匹配 {{count}} 处', { count }),
			}
		case 'matches':
			return { ...row, value: t('替换 {{count}} 处', { count }) }
		case 'pending_files': {
			if (!row.recovery) return row
			let targets = row.recovery.chapters.join(' · ')
			if (row.recovery.bible)
				targets += (targets ? ' · ' : '') + t('设定集', { ns: 'bible' })
			return {
				...row,
				label: t('已提交，待恢复'),
				value: t(
					'有 {{count}} 个文件未写入（{{targets}}）。请检查存储后重新打开工程，不要重复替换。',
					{ count, targets },
				),
			}
		}
		case 'item_saved':
		case 'item_unchanged':
		case 'item_failed':
			return {
				...row,
				label: t('第 {{count}} 项', { count }),
				value:
					row.copy === 'item_failed'
						? failure(value)
						: row.copy === 'item_saved'
							? t('已保存')
							: t('未改动'),
			}
		case 'scene_changed':
		case 'scene_unchanged':
		case 'scene_failed': {
			const n = /\d+$/u.exec(label)?.[0]
			return {
				...row,
				label: n ? t('场景 {{n}}', { n }) : t('对应场景'),
				value:
					row.copy === 'scene_failed'
						? failure(value)
						: row.copy === 'scene_unchanged'
							? t('场景未变化')
							: count
								? t('已应用 {{count}} 条调度', { count })
								: t('场景已更新'),
			}
		}
		default:
			return row
	}
}

function failure(reason?: string) {
	return reason
		? t('失败：{{reason}}', { reason: toolDiagnostic(reason) })
		: t('执行失败')
}
