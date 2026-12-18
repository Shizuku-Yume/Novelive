import type {
	AssetCandidateDto,
	CommandOutput,
} from '@novelive/creator/contract'
import { useCallback, useEffect } from 'react'
import {
	invalidateCachedQuery,
	useCachedQuery,
} from '../../hooks/useCachedQuery'
export type Candidate = AssetCandidateDto & {
	groupId: string
	decision: CommandOutput<'bibleAssets.candidateGroup'>['targets'][number]['decision']
}
export async function candidates(
	workId: string,
	assetId: string,
	groupId?: string,
) {
	const groups: string[] = []
	if (groupId) groups.push(groupId)
	else {
		let cursor: string | undefined
		do {
			const page = await window.novelive.call('bibleAssets.get', {
				workId,
				assetId,
				cursor,
				limit: 200,
			}).promise
			groups.push(...page.candidateGroupIds)
			cursor = page.nextCursor ?? undefined
		} while (cursor)
	}
	const all = new Map<string, Candidate>()
	for (const groupId of groups) {
		const group = await window.novelive.call('bibleAssets.candidateGroup', {
			workId,
			groupId,
		}).promise
		const target = group.targets.find((x) => x.assetId === assetId)
		if (target)
			for (const row of target.candidates)
				all.set(row.candidateId, { ...row, groupId, decision: target.decision })
	}
	return [...all.values()].sort((a, b) => a.number - b.number)
}
const refreshes = new Map<string, Set<() => Promise<void>>>()
const queryKey = (workId: string, assetId: string) =>
	JSON.stringify(['asset-candidates', workId, assetId])

export async function refreshAssetCandidates(workId: string, assetId: string) {
	const key = queryKey(workId, assetId)
	invalidateCachedQuery(key)
	await Promise.all([...(refreshes.get(key) ?? [])].map((refresh) => refresh()))
}

export function useCandidates(workId: string, assetId?: string) {
	const key = assetId === undefined ? null : queryKey(workId, assetId)
	const { data, error, isLoading, mutate } = useCachedQuery(key, () =>
		assetId === undefined ? Promise.resolve([]) : candidates(workId, assetId),
	)
	useEffect(() => {
		if (key === null) return
		const listeners = refreshes.get(key) ?? new Set()
		listeners.add(mutate)
		refreshes.set(key, listeners)
		return () => {
			listeners.delete(mutate)
			if (!listeners.size) refreshes.delete(key)
		}
	}, [key, mutate])
	const refresh = useCallback(
		() =>
			assetId === undefined
				? Promise.resolve()
				: refreshAssetCandidates(workId, assetId),
		[workId, assetId],
	)
	return { rows: data ?? [], error, isLoading, refresh }
}
