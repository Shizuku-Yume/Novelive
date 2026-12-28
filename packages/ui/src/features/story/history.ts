import {
	replacesCommitment,
	type StoryOccurrence,
	type StoryRunHead,
} from '@novelive/creator/contract'
import { scoped } from '../../i18n'
import { factText, type Run } from './run'

const t = scoped('story')

/** 同一开局未必是同一条线。旧档和失去父线的存档都单独列出。 */
export function routeTree(runs: StoryRunHead[]) {
	const ids = new Set(runs.map((run) => run.runId))
	const children = new Map<string, StoryRunHead[]>()
	const roots: StoryRunHead[] = []
	for (const run of runs) {
		const parent = run.from?.runId
		if (!parent || !ids.has(parent)) roots.push(run)
		else {
			const group = children.get(parent)
			if (group) group.push(run)
			else children.set(parent, [run])
		}
	}
	const rows: {
		run: StoryRunHead
		label: string
		depth: number
		parent?: string
	}[] = []
	function visit(run: StoryRunHead, depth: number, parent?: string) {
		// 列表按最近游玩排序；短号只取决于存档身份，不随新增、换线或删除而改变。
		const label = Number.parseInt(run.runId.slice(0, 8), 16)
			.toString(36)
			.toUpperCase()
		rows.push({ run, label, depth, parent })
		for (const child of children.get(run.runId) ?? [])
			visit(child, depth + 1, label)
	}
	for (const run of roots) visit(run, 0)
	return rows
}

interface Moment {
	id: string
	beat: number
	label?: string
	text: string
	pending?: boolean
}

/** 只用当时公开的称呼和亲见的事件。旧记事没有听众和出处，不能拿来补公开回顾。 */
export function recap({ role, state }: Run) {
	const { beats, events = [], divergedAt } = state
	const names: Record<string, string> = {}
	if (role.characterId) names[role.characterId] = role.name
	const groups: Moment[][] = []
	let group: Moment[] = []
	const visible = new Map<string, { event: StoryOccurrence; moment: Moment }>()
	let next = 0
	for (const [i, beat] of beats.entries()) {
		const choice = beat.me && divergedAt !== undefined && i >= divergedAt
		if (choice || beat.chapterId !== beats[i - 1]?.chapterId) {
			group = []
			groups.push(group)
		}
		const shared = !beat.private && !beat.inner
		if (shared) {
			if (beat.characterId && beat.name) names[beat.characterId] = beat.name
			if (beat.revealed) Object.assign(names, beat.revealed)
			if (choice) {
				group.push({
					id: `choice:${i}`,
					beat: i,
					label: t('我的选择'),
					text: beat.text,
				})
			}
		}
		while (events[next]?.beat === i) {
			const event = events[next++]
			if (!shared || event.private || !event.witnesses.includes('me')) continue
			const prior = event.replaces && visible.get(event.replaces)
			if (event.replaces && !prior) continue
			const moment = consequence(event, names)
			if (!moment) continue
			if (prior && replacesCommitment(prior.event, event))
				prior.moment.pending = false
			visible.set(event.id, { event, moment })
			// 同一句的解决事件也可能被记录为结局。
			const last = group.at(-1)
			if (
				event.kind === 'ending' &&
				last?.beat === i &&
				!last.label &&
				last.text === moment.text
			)
				group.pop()
			group.push(moment)
		}
	}
	return groups.filter((items) => items.length).reverse()
}

function consequence(
	event: StoryOccurrence,
	names: Record<string, string>,
): Moment | undefined {
	const { id, beat, kind, text } = event
	switch (kind) {
		case 'promise':
			return { id, beat, text, label: t('约定'), pending: true }
		case 'kept':
			return { id, beat, text, label: t('已履约') }
		case 'missed':
			return { id, beat, text, label: t('未履约') }
		case 'refused':
			return { id, beat, text, label: t('已拒绝') }
		case 'ending':
			return { id, beat, text, label: t('结局') }
		case 'gain':
			return { id, beat, text: t('得到 {{name}}', { name: text }) }
		case 'lose':
			return { id, beat, text: t('失去 {{name}}', { name: text }) }
		case 'witness':
		case 'rumor':
		case 'denial':
		case 'transfer':
		case 'resolved':
			return {
				id,
				beat,
				text: factText(event, (who) =>
					who === 'me' ? t('我') : (names[who] ?? t('对方')),
				),
			}
	}
}
