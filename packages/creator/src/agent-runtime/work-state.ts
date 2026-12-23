import { runningAction } from '../domain/board'
import { listItems } from '../domain/items'
import { adaptationChapters } from '../domain/outline'
import type { ChapterStatus, DomainProject } from '../domain/project'

const WORK_STATUS: Record<string, string> = {
	idle: '未开始',
	running: '制作中',
	paused: '已暂停',
	waiting_confirm: '等待创作者确认',
	needs_attention: '需要处理',
	done: '已完成',
}
const CHAPTER_STATUS: Record<ChapterStatus, string> = {
	pending: '未开始',
	writing: '编剧中',
	reviewing: '审稿中',
	directing: '编排演出中',
	illustrating: '出图中',
	ready: '待发布',
	published: '已发布',
	needs_attention: '需要处理',
}

/** 制片回答“现在到哪了、卡在哪”所需的状态，由程序直接给出。 */
export function producerState(project: DomainProject, workId: string): string {
	const work = project.store.getWork(workId)
	const chapters = adaptationChapters(project, workId)
	const counts = new Map<ChapterStatus, number>()
	for (const { status } of chapters)
		counts.set(status, (counts.get(status) ?? 0) + 1)
	const running = project.store
		.listSessions(workId)
		.filter((s) => s.status === 'running' && s.role !== 'producer')
	const { items, actionableCount } = listItems(project, { workId, limit: 8 })
	return [
		work && `作品：${work.title}（${WORK_STATUS[work.status] ?? work.status}）`,
		`章节：共 ${chapters.length} 章${[...counts].map(([k, n]) => `，${CHAPTER_STATUS[k]} ${n} 章`).join('')}`,
		`正在进行：${
			running
				.slice(-6)
				.map((s) => {
					const action = runningAction(project, workId, s.sessionId)
					return `${s.title}${action ? `（${action}）` : ''}`
				})
				.join('；') || '无'
		}`,
		actionableCount
			? `需要创作者处理（${actionableCount} 项）：\n${items.map((i) => `- ${i.reason}${i.impact ? `；影响：${i.impact}` : ''}`).join('\n')}`
			: '需要创作者处理：无',
	]
		.filter(Boolean)
		.join('\n')
}

const MAX_LISTED_CHAPTERS = 150

/** 创作者说的是标题和名字，工具要的是编号；对照表直接给出，不让模型猜。 */
export function workIndex(project: DomainProject, workId: string): string {
	const chapters = adaptationChapters(project, workId)
	const named = project.database
		.prepare(`SELECT b.domain,b.object_id id,json_extract(b.body,'$.name') name FROM work w JOIN bible_object b ON b.scope IN
			('', 'volumes/' || w.volume_id || '/', 'volumes/' || w.volume_id || '/works/' || w.work_id || '/')
			WHERE w.work_id=? AND b.domain IN ('character','location') GROUP BY b.domain,b.object_id ORDER BY b.domain,b.object_id`)
		.all(workId)
	const names = (domain: string) =>
		named
			.filter((row) => row.domain === domain)
			.map((row) => `${row.id} ${row.name}`)
			.join('；')
	return [
		chapters.length > 0 &&
			`章节目录（编号 标题 · 状态；创作者说「第二章」指标题，不是编号里的数字；vN 是剧本现在的版本，和你读过的不同就先用 script_read_chapter 重读再说）：\n${chapters
				.slice(0, MAX_LISTED_CHAPTERS)
				.map(
					(c) =>
						`${c.chapterId} ${c.title} · ${CHAPTER_STATUS[c.status]} · v${c.revision}`,
				)
				.join('\n')}`,
		chapters.length > MAX_LISTED_CHAPTERS &&
			`其余 ${chapters.length - MAX_LISTED_CHAPTERS} 章用 source_read 查目录。`,
		names('character') && `角色编号：${names('character')}`,
		names('location') && `地点编号：${names('location')}`,
	]
		.filter(Boolean)
		.join('\n')
}
