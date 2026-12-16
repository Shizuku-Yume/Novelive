export type AttachmentOrigin = Readonly<{ workId: string; objectId: string }>

/** 选择文件前固定目标；选择器和读取完成期间的导航不改变提交归属。 */
export async function attachToOrigin<T>(
	origin: AttachmentOrigin,
	pick: () => Promise<readonly T[]>,
	commit: (origin: AttachmentOrigin, files: readonly T[]) => Promise<void>,
) {
	const captured = { workId: origin.workId, objectId: origin.objectId }
	const files = await pick()
	if (files.length) await commit(captured, files)
}
