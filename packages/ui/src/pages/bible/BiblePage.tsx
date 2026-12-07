import { commandError } from '@novelive/creator/contract'
import { useEffect, useState } from 'react'
import { useParams, useSearchParams } from 'react-router-dom'
import { BibleProjectionView } from './BibleProjectionView'
import { useBibleProjection } from './useBibleProjection'

/**
 * 设定集页入口：只负责路由参数与卷切换/刷新组合，
 * 数据与副作用在 useBibleProjection，渲染在 BibleProjectionView。
 *
 * 缺省卷（BI-8）：没有 volume 参数时用书库登记的作品归属卷，
 * 而不是硬编码第一卷；参数指向工程里不存在的卷时重定向回归属卷。
 */
export function BiblePage() {
	const { id: workId } = useParams()
	const [params, setParams] = useSearchParams()
	const requested = params.get('volume')
	// 归属卷解析结果：undefined 还在读，null 表示书库不可达或查不到，
	// 此时退回 v0001 让页面自身的错误呈现接管而不是停在空白屏。
	const [home, setHome] = useState<string | null | undefined>()

	useEffect(() => {
		if (!workId) return
		let active = true
		const request = window.novelive.call('library.list', {})
		void request.promise.then(
			(result) => {
				if (!active) return
				const work = result.works.find((entry) => entry.workId === workId)
				const homeVolume = work?.project?.volumeId ?? null
				setHome(homeVolume)
				if (!homeVolume) return
				// 仅无参数时重定向到归属卷；参数卷不存在时由 bible.get 的
				// not_found 错误上屏（useBibleProjection 再带回归属卷）。
				if (!requested) setParams({ volume: homeVolume }, { replace: true })
			},
			(error: unknown) => {
				if (!active) return
				// 取消是预期条件；其余失败按「查不到归属卷」处理，
				// 页面退回 v0001 后由 bible.get 的错误呈现覆盖真实原因。
				if (commandError.check(error) && error.code === 'cancelled') return
				setHome(null)
			},
		)
		return () => {
			active = false
			request.cancel()
		}
	}, [workId, requested, setParams])

	const volumeId = requested ?? (home ? home : home === null ? 'v0001' : '')
	if (!volumeId) {
		// 归属卷还在解析：等一帧内的重定向，避免用错卷先渲染再闪烁。
		return null
	}
	return (
		<BibleProjection
			key={`${workId}/${volumeId}`}
			workId={workId}
			volumeId={volumeId}
			changeVolume={(volume) => setParams({ volume })}
			initialCategory={params.get('category') ?? undefined}
			initialEntry={params.get('entry') ?? undefined}
		/>
	)
}

function BibleProjection({
	workId,
	volumeId,
	changeVolume,
	initialCategory,
	initialEntry,
}: {
	workId: string | undefined
	volumeId: string
	changeVolume(volume: string): void
	initialCategory?: string
	initialEntry?: string
}) {
	const projection = useBibleProjection({
		workId,
		volumeId,
		initialCategory,
		initialEntry,
	})
	return (
		<BibleProjectionView
			projection={projection}
			volumeId={volumeId}
			changeVolume={changeVolume}
		/>
	)
}
