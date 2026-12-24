import {
	type CrewQueueSnapshotDto,
	crewAlertEvent,
	crewSummaryEvent,
} from '@novelive/creator/contract'
import { useEffect, useState } from 'react'
import { type HumanizedError, humanizeError } from '../../format/errors'
import { onCreatorEvent, readQueue } from './api'

type QueueSnapshot = { queue?: CrewQueueSnapshotDto; error?: HumanizedError }

export function useProductionQueue(ready: boolean) {
	const [snapshot, setSnapshot] = useState<QueueSnapshot>()
	useEffect(() => {
		if (!ready) {
			setSnapshot(undefined)
			return
		}
		let revision = 0
		const load = async () => {
			const current = ++revision
			try {
				const queue = await readQueue()
				if (current === revision) setSnapshot({ queue })
			} catch (cause) {
				if (current === revision) setSnapshot({ error: humanizeError(cause) })
			}
		}
		const off = onCreatorEvent(({ event }) => {
			if (event.type === 'crew.queueChanged') {
				revision++
				setSnapshot({ queue: event.payload })
				return
			}
			if (
				event.type === 'crew.boardChanged' ||
				crewSummaryEvent.check(event) ||
				crewAlertEvent.check(event)
			)
				void load()
		})
		void load()
		return () => {
			revision++
			off()
		}
	}, [ready])
	return ready ? snapshot : undefined
}
