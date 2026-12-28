import type { CommandInput, DirectionSaved } from '@novelive/creator/contract'
import { useEffect, useEffectEvent, useState } from 'react'
import { humanizeError } from '../../format/errors'

import type { DrawSelection } from './artSelection'

export type OpenPlan = {
	plan: DirectionSaved
	drawing: boolean
	draw?: DrawSelection
}

// The IPC request contains image IDs, but not the selected edits for each image.
const running = new Map<
	string,
	{ workId: string; chapterId: string; cancel: () => void; draw: DrawSelection }
>()

export function stopDrawing(planId: string) {
	return running.get(planId)?.cancel
}

export async function drawImages(
	request: CommandInput<'direction.drawArt'>,
	selected: number[],
) {
	const { planId, workId, chapterId } = request
	if (running.has(planId)) return
	const job = window.novelive.call('direction.drawArt', request)
	running.set(planId, {
		workId,
		chapterId,
		cancel: () => job.cancel(),
		draw: { selected, assetIds: request.assetIds },
	})
	try {
		return await job.promise
	} finally {
		running.delete(planId)
	}
}

export function useArtPlans(
	workId: string,
	chapterId: string,
	enabled: boolean,
	onRead: (plans: OpenPlan[]) => void,
) {
	const [error, report] = useState<string>()
	const receive = useEffectEvent(onRead)
	useEffect(() => {
		if (!enabled || error) return
		let closed = false
		let timer: number
		const draws = new Map<string, DrawSelection>()
		async function read() {
			// A read started under the draw lock may still return an intermediate
			// revision even if the IPC promise settles before the response arrives.
			const inFlight = new Set<string>()
			for (const [id, job] of running) {
				if (job.workId !== workId || job.chapterId !== chapterId) continue
				inFlight.add(id)
				draws.set(id, job.draw)
			}
			try {
				const { plans } = await window.novelive.call('direction.openArt', {
					workId,
					chapterId,
				}).promise
				if (closed) return
				const snapshots = plans.map((plan) => ({
					plan,
					draw: draws.get(plan.art.planId),
					drawing:
						inFlight.has(plan.art.planId) ||
						plan.art.targets.some((target) => target.status === 'drawing'),
				}))
				receive(snapshots)
				if (inFlight.size || snapshots.some((item) => item.drawing))
					timer = window.setTimeout(read, 1000)
			} catch (cause) {
				if (!closed) report(humanizeError(cause).message)
			}
		}
		void read()
		return () => {
			closed = true
			clearTimeout(timer)
		}
	}, [workId, chapterId, enabled, error])
	return { error, reload: () => report(undefined) }
}
