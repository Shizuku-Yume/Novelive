import {
	crewSummaryEvent,
	type RoleSummaryDto,
} from '@novelive/creator/contract'
import { useEffect, useState } from 'react'
import { type HumanizedError, humanizeError } from '../../format/errors'
import { onCreatorEvent, onCreatorReady, readRoles } from './api'

type CrewSnapshot = {
	workId: string
	roles?: RoleSummaryDto[]
	error?: HumanizedError
}

export function useCrewRoles(workId: string) {
	const [snapshot, setSnapshot] = useState<CrewSnapshot>()
	useEffect(() => {
		let revision = 0
		const load = async () => {
			const current = ++revision
			try {
				const { roles } = await readRoles(workId)
				if (current === revision) setSnapshot({ workId, roles })
			} catch (cause) {
				if (current === revision)
					setSnapshot({ workId, error: humanizeError(cause) })
			}
		}
		const off = onCreatorEvent(({ event }) => {
			if (!crewSummaryEvent.check(event) || event.payload.workId !== workId)
				return
			// 实时推送比在途的首次读取更新；不让晚到的旧快照覆盖它。
			revision++
			setSnapshot({ workId, roles: event.payload.roles })
		})
		const offReady = onCreatorReady(load)
		void load()
		return () => {
			revision++
			offReady()
			off()
		}
	}, [workId])
	return snapshot?.workId === workId ? snapshot : undefined
}
