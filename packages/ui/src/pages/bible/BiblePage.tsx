import { useState } from 'react'
import { useParams, useSearchParams } from 'react-router-dom'
import { BibleProjectionView } from './BibleProjectionView'
import { useBibleProjection } from './useBibleProjection'

/**
 * 设定集页入口：只负责路由参数与卷切换/刷新组合，
 * 数据与副作用在 useBibleProjection，渲染在 BibleProjectionView。
 */
export function BiblePage() {
	const { id: workId } = useParams()
	const [params, setParams] = useSearchParams()
	const volumeId = params.get('volume') ?? 'v0001'
	const [attempt, setAttempt] = useState(0)
	return (
		<BibleProjection
			key={`${workId}/${volumeId}/${attempt}`}
			workId={workId}
			volumeId={volumeId}
			changeVolume={(volume) => setParams({ volume })}
			refresh={() => setAttempt((value) => value + 1)}
		/>
	)
}

function BibleProjection({
	workId,
	volumeId,
	changeVolume,
	refresh,
}: {
	workId: string | undefined
	volumeId: string
	changeVolume(volume: string): void
	refresh(): void
}) {
	const projection = useBibleProjection({ workId, volumeId })
	return (
		<BibleProjectionView
			projection={projection}
			volumeId={volumeId}
			changeVolume={changeVolume}
			refresh={refresh}
		/>
	)
}

export { approvalNotice } from './candidateHelpers'
