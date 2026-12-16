import type { AssetCandidateDto } from '@novelive/creator/contract'
import { useEffect, useState } from 'react'
import { call } from '../studio'
import { useJob } from './api'
export type Candidate = AssetCandidateDto & { groupId: string }
export async function candidates(
	workId: string,
	assetId: string,
	groupId?: string,
) {
	const groups = groupId
		? [groupId]
		: (await call('bibleAssets.get', { workId, assetId })).candidateGroupIds
	const all: Candidate[] = []
	for (const groupId of groups) {
		let cursor: string | undefined
		do {
			const page = await call('bibleAssets.candidates', {
				workId,
				assetId,
				groupId,
				cursor,
				limit: 200,
			})
			for (const row of page.candidates)
				if (row.state === 'pending' && row.cachePath)
					all.push({ ...row, groupId })
			cursor = page.nextCursor ?? undefined
		} while (cursor)
	}
	return all
}
export function useCandidates(
	workId: string,
	assetId?: string,
	groupId?: string,
	revision?: number,
) {
	const [rows, set] = useState<Candidate[]>([])
	const { fail } = useJob()
	useEffect(() => {
		let active = true
		set([])
		if (assetId)
			void candidates(workId, assetId, groupId).then((rows) => {
				if (active)
					set(
						rows.filter(
							(c) => revision === undefined || c.targetRevision === revision,
						),
					)
			}, fail)
		return () => {
			active = false
		}
	}, [workId, assetId, groupId, revision, fail])
	return rows
}
