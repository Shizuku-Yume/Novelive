import {
	exportProject,
	previewExport,
} from '../../../packages/creator/src/share/project'
export async function release({
	destination,
	...options
}: Parameters<typeof previewExport>[0] & { destination: string }) {
	const { manifestId } = await previewExport(options)
	return exportProject({ manifestId, destination })
}
