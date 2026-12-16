import type {
	StyleDto,
	StyleLibraryProgressEvent,
} from '@novelive/creator/contract'
import { useCallback, useEffect, useRef, useState } from 'react'
import { humanizeError } from '../../format/errors'
import { invalidateCachedQuery } from '../../hooks/useCachedQuery'
import { call, onCreatorEvent } from '../studio'

export { call }
export type Progress = StyleLibraryProgressEvent['payload']

export function catalogCover(style: StyleDto) {
	const sample =
		style.references.find((r) => r.sampleStatus === 'confirmed') ??
		style.references[0]
	if (sample)
		return {
			styleId: style.id,
			file: sample.file,
			cacheKey: `styles:cover:${style.id}:${sample.file}`,
		}
}

export function useStyleCatalog(ready: boolean) {
	const [styles, set] = useState<StyleDto[]>()
	const [progress, track] = useState<Record<string, Progress>>({})
	const [error, fail] = useState<string>()
	const version = useRef(0)
	const covers = useRef(new Set<string>())
	const refresh = useCallback(async () => {
		const v = ++version.current
		try {
			const result = await call('styleLibrary.list', {})
			if (v === version.current) {
				// 只淘汰离开目录的封面，改名或进度事件不能打断同一文件的在途读取。
				const next = new Set<string>()
				for (const style of result.styles) {
					const cover = catalogCover(style)
					if (cover) next.add(cover.cacheKey)
				}
				for (const key of covers.current) {
					if (!next.has(key)) invalidateCachedQuery(key)
				}
				covers.current = next
				set(result.styles)
				fail(undefined)
			}
		} catch (e) {
			if (v === version.current) fail(humanizeError(e).message)
		}
	}, [])
	useEffect(() => {
		if (!ready) return
		const stop = onCreatorEvent(({ event }) => {
			if (event.type === 'styleLibrary.changed') void refresh()
			if (event.type === 'styleLibrary.progress') {
				const update = event.payload
				track((current) => ({ ...current, [update.styleId]: update }))
				if (update.imagesDone === undefined || update.state !== 'running')
					void refresh()
			}
		})
		void refresh()
		return () => {
			version.current++
			stop()
		}
	}, [ready, refresh])

	// 创建和删除的回执可能先于 changed 触发的重读到达，跳转时先应用已确认的结果。
	function created(style: StyleDto) {
		set((rows) =>
			!rows || rows.some((row) => row.id === style.id)
				? rows
				: [...rows, style],
		)
	}
	function removed(id: string) {
		set((rows) => rows?.filter((row) => row.id !== id))
		track((current) => {
			if (!(id in current)) return current
			const next = { ...current }
			delete next[id]
			return next
		})
	}
	return { styles, error, refresh, progress, created, removed }
}
export async function imageFile(file: File) {
	const bytes = new Uint8Array(await file.arrayBuffer())
	let binary = ''
	for (let i = 0; i < bytes.length; i += 0x8000)
		binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000))
	return { fileName: file.name, bytesBase64: btoa(binary) }
}
