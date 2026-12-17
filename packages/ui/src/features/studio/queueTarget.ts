import type { CrewItem, CrewQueueSnapshotDto } from '@novelive/creator/contract'

type Requests = CrewQueueSnapshotDto['entries'][number]['resumeRefs']

export function queueTarget(
	workId: string,
	unknown: Requests,
	item?: CrewItem,
	needs?: CrewItem[],
) {
	const params = new URLSearchParams({ workId })
	// 主任务中断与子请求共用被阻塞任务，执行号却可能不同。
	const requests =
		item?.sourceKind === 'interruption'
			? unknown.filter(
					(ref) =>
						ref.executionId === item.target.id ||
						item.blockedIds.includes(ref.taskId) ||
						needs?.some(
							(other) =>
								other.sourceKind === 'request' &&
								other.sourceId === ref.requestKey &&
								other.blockedIds.some((id) => item.blockedIds.includes(id)),
						),
				)
			: unknown
	const requestKey =
		item?.sourceKind === 'request'
			? item.sourceId
			: (requests.length === 1
					? requests[0]
					: unknown.length === 1
						? unknown[0]
						: undefined
				)?.requestKey
	if (requestKey) params.set('requestKey', requestKey)
	return '/queue?' + params
}
