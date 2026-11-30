import { useEffect, useMemo, useRef, useState } from 'react'
import {
	type AssetLabelInfo,
	assetLabelInfoFromBible,
} from '../../format/asset'
import type { EditorOpening } from './types'

export function useEditorAssetInfo({
	id,
	workVolumeId,
	opening,
}: {
	id: string
	workVolumeId: string | undefined
	opening: EditorOpening | undefined
}) {
	// --- 设定集素材名（拿不到时静默退回speakerNames，编辑器不阻塞） ---
	const [bibleNames, setBibleNames] = useState<AssetLabelInfo | null>(null)
	const bibleKeyRef = useRef('')
	useEffect(() => {
		// 卷 id 未知时先不取：拿错卷的设定集比拿不到更糟。
		if (!workVolumeId) return
		const key = `${id}${workVolumeId}`
		// 同一卷的重取（章节切换等）保留旧名直到新结果回来，避免闪空。
		if (bibleKeyRef.current !== key) {
			bibleKeyRef.current = key
			setBibleNames(null)
		}
		const pending = window.novelive.call('bible.get', {
			workId: id,
			volumeId: workVolumeId,
		})
		pending.promise.then(
			(bible) => setBibleNames(assetLabelInfoFromBible(bible)),
			() => {},
		)
		return () => pending.cancel()
	}, [id, workVolumeId])
	const assetInfo = useMemo<AssetLabelInfo>(
		() => ({
			...(bibleNames ?? {}),
			characters: {
				...(bibleNames?.characters ?? {}),
				...(opening?.speakerNames ?? {}),
			},
		}),
		[bibleNames, opening],
	)
	// 预览效果用 ref 读 assetInfo：设定集晚到不该重启正在播的预览。
	const assetInfoRef = useRef(assetInfo)
	assetInfoRef.current = assetInfo

	return { assetInfo, assetInfoRef }
}
