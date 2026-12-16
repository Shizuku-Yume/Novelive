import type {
	OutlineSelection,
	OutlineSnapshot,
} from '@novelive/creator/contract'

// Only project pending volume boundaries onto the cloned, ordered rows.
// The creator owns validation, source history and the final commit.
export function previewVolumes(
	source: OutlineSnapshot['volumes'],
	chapters: OutlineSnapshot['chapters'],
	selection: OutlineSelection,
) {
	const volumes = [...source]
	for (const change of selection.changes ?? []) {
		if (change.kind === 'mergeVolumes') {
			for (const c of chapters)
				if (c.volumeId === change.nextVolumeId) c.volumeId = change.volumeId
			const i = volumes.findIndex((v) => v.volumeId === change.nextVolumeId)
			if (i >= 0) volumes.splice(i, 1)
			continue
		}
		if (change.kind !== 'splitVolume' && change.kind !== 'moveBoundary')
			continue
		const index = chapters.findIndex((c) => c.chapterId === change.chapterId)
		if (index < 1) continue
		const old = chapters[index].volumeId
		if (change.kind === 'splitVolume') {
			const at = volumes.findIndex((v) => v.volumeId === old)
			volumes.splice(at + 1, 0, {
				volumeId: change.volumeId,
				title: change.title,
				workIds: [change.workId],
			})
		} else {
			const i = volumes.findIndex((v) => v.volumeId === change.volumeId)
			if (i <= 0) continue
			for (const c of chapters.slice(0, index))
				if (c.volumeId === change.volumeId) c.volumeId = volumes[i - 1].volumeId
		}
		for (const c of chapters.slice(index)) {
			if (c.volumeId !== old) break
			c.volumeId = change.volumeId
		}
	}
	return volumes
}
