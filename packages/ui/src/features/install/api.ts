import type { ShareProgress } from '@novelive/creator/contract'

export const choose = () => window.novelive.pickFiles('package')
export const pathFor = (file: File) => window.novelive.filePathForFile?.(file)
export const destination = () => window.novelive.pickFolder()
export const openProjects = (directory: string) =>
	window.novelive.call('library.open', { directory }).promise
export const pending = () => window.novelive.host.installed?.hasOpenFile()
export const takeFile = () => window.novelive.host.installed?.takeOpenFile()
export const onOpen = (run: () => void) =>
	window.novelive.on('package.open', run)

export function share() {
	const api = window.novelive.host.share
	if (!api) throw new Error('Package host unavailable')
	return api
}

export async function inspect(path: string) {
	const response = await share().call({
		operation: 'inspectImport',
		packagePath: path,
	})
	if (!response.ok)
		return { path, error: response.error.code, message: response.error.message }
	return { path, preview: response.result }
}

export type Inspection = Awaited<ReturnType<typeof inspect>>
export type Preview = NonNullable<Inspection['preview']>
export type Item = Preview['works'][number]

export async function applyPackage(
	path: string,
	preview: Preview,
	approved: Set<string>,
	operationId: string,
	project: string | undefined,
	progress: (value: ShareProgress) => void,
) {
	const api = share()
	const off = api.onProgress?.((event) => {
		if (event.operationId === operationId) progress(event)
	})
	try {
		if (project)
			return await api.call({
				operation: 'importAsProject',
				operationId,
				packagePath: path,
				destination: project,
			})
		const approvedUpdates = preview.works.flatMap((w) =>
			w.relation === 'update' && approved.has(w.work.workId)
				? [
						{
							workId: w.work.workId,
							installedVersion: w.installedVersion,
							incomingVersion: w.work.version,
						},
					]
				: [],
		)
		return await api.call({
			operation: 'import',
			operationId,
			packagePath: path,
			packageId: preview.packageId,
			approvedUpdates,
		})
	} finally {
		off?.()
	}
}
