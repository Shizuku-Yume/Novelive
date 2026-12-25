import type { CommandOutput } from '../../contract'
import { listAlerts, markRead, resolveAlert } from '../../domain/alerts'
import { primaryStyle } from '../../domain/assets'
import { DomainProjectError } from '../../domain/project'
import type { CapabilityHandlerModule, CrewHandlerContext } from './types'

export const alertsHandlerModule: CapabilityHandlerModule<CrewHandlerContext> =
	{
		capability: 'alerts',
		register(registry, ctx) {
			const projects = async (workId?: string) => {
				const ids = workId
					? [workId]
					: [
							...new Set(
								(await ctx.deps.listBoundWorkIds?.()) ?? ctx.runtimes.keys(),
							),
						]
				const opened = await Promise.allSettled(
					ids.map(async (id) => ({
						workId: id,
						project: await ctx.openProjectForWork(id),
					})),
				)
				// 汇总时跳过文件夹已不在的作品；点名查某一部才报错。
				return opened.flatMap((o) => {
					if (o.status === 'fulfilled') return [o.value]
					if (workId) throw o.reason
					return []
				})
			}
			registry.register('crew.alerts', (input) =>
				ctx.runWrapped(async () => {
					const bound = await projects(input.workId)
					const rows = bound
						.flatMap(({ project, workId }) => listAlerts(project, workId))
						.sort((a, b) => b.createdAt - a.createdAt)
					const start = input.cursor
						? rows.findIndex((r) => r.alertId === input.cursor) + 1
						: 0
					if (input.cursor && !start)
						throw new DomainProjectError('not_found', '通知游标已过期。')
					const page = rows.slice(
						start,
						input.limit ? start + input.limit : undefined,
					)
					const groups: CommandOutput<'crew.alerts'>['groups'] = []
					for (const { project, workId } of bound) {
						const entries = page.filter((e) => e.workId === workId)
						if (!entries.length) continue
						const work = project.store.getWork(workId)
						if (!work) continue
						const pending = entries.filter(
							(e) => e.status === 'pending' || e.status === 'in_progress',
						)
						const style = primaryStyle(project, workId)
						groups.push({
							workId,
							title: work.title,
							coverRef: style?.currentContent?.path ?? style?.filePath ?? null,
							pendingCount: rows.filter(
								(e) => e.workId === workId && e.status === 'pending',
							).length,
							unreadCount: rows.filter(
								(e) => e.workId === workId && e.readAt === null,
							).length,
							pending,
							processed: entries.filter((e) => !pending.includes(e)),
						})
					}
					return {
						groups,
						unreadCount: rows.filter((e) => e.readAt === null).length,
						nextCursor:
							start + page.length < rows.length
								? page[page.length - 1].alertId
								: null,
					}
				}),
			)
			registry.register('crew.alert.resolve', ({ workId, alertId }) =>
				ctx.runWrapped(async () =>
					resolveAlert(await ctx.openProjectForWork(workId), workId, alertId),
				),
			)
			registry.register('crew.alert.read', (input) =>
				ctx.runWrapped(async () => {
					const bound = await projects(input.workId)
					// Materialize the entire delivery set before the first update. Never use a
					// page, a wall clock watermark or a global boolean as the read receipt.
					const snapshot = bound.map(({ workId, project }) => {
						if ('alertId' in input) resolveAlert(project, workId, input.alertId)
						const ids =
							'alertId' in input
								? [input.alertId]
								: listAlerts(project, workId)
										.filter((r) => r.readAt === null)
										.map((r) => r.alertId)
						return { project, workId, ids }
					})
					const now = Date.now()
					return {
						updated: snapshot.reduce(
							(n, { project, workId, ids }) =>
								n + markRead(project, workId, ids, now),
							0,
						),
					}
				}),
			)
		},
	}
