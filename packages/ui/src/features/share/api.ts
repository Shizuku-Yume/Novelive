import type { ExportPreview, ShareProgress } from '@novelive/creator/contract'
import { coverImageUrl } from '../../hooks/coverImage'
export type Scope = ExportPreview['scope']['level']
export type Warning = ExportPreview['warnings'][number]
export const choose = (title: string) =>
	window.novelive.pickPackageDestination?.(title)
export function reveal(file: string) {
	const cut = Math.max(file.lastIndexOf('/'), file.lastIndexOf('\\')) + 1
	void window.novelive.host.revealPath?.({
		root: file.slice(0, cut),
		path: file.slice(cut),
	})
}
export const desktop = () => window.novelive.host.share
export async function inspect(
	workId: string,
	level: Scope,
	includeSource: boolean,
) {
	const { works } = await window.novelive.call('library.list', {}).promise
	const project = works.find((w) => w.workId === workId)?.project
	const host = desktop()
	if (!project || !host) throw new Error('No project or share host')
	const { volumeId, directory } = project
	const response = await host.call({
		operation: 'previewExport',
		projectRoot: directory,
		scope:
			level === 'work'
				? { level, volumeId, workId }
				: level === 'volume'
					? { level, volumeId }
					: { level },
		includeSource,
	})
	if (!response.ok) throw response.error
	const library = works.map((w) => ({
		...w,
		coverUrl: coverImageUrl(w.mainVisual),
	}))
	return { manifest: response.result, library }
}
export type Preview = Awaited<ReturnType<typeof inspect>>
export async function write(
	manifestId: string,
	destination: string,
	operationId: string,
	progress: (event: ShareProgress) => void,
) {
	const host = desktop()
	if (!host) throw new Error('No share host')
	const off = host.onProgress?.((p) => {
		if (p.operationId === operationId && p.operation === 'export') progress(p)
	})
	try {
		const r = await host.call({
			operation: 'export',
			manifestId,
			destination,
			operationId,
		})
		if (!r.ok) throw r.error
		return r.result.works
	} finally {
		off?.()
	}
}
