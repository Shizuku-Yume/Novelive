import {
	type ChapterRef,
	type ProjectDocument,
	projectFiles,
} from '@novelive/format/model'

// 未建引用索引的旧稿也可能用到别章的素材。每次打开只探查一次场次，不保留正文或段落表。
// 编辑器和制作组可以同时持有同一工程的不同句柄，文件变动按工程根目录失效。
const counts = new Map<
	string,
	Map<string, { revision: number; count: Promise<number> }>
>()

export function chapterSceneCount(
	project: {
		readonly root: string
		readOptional<T>(file: ProjectDocument<T>): Promise<T | undefined>
	},
	ref: ChapterRef,
	revision: number,
) {
	let index = counts.get(project.root)
	if (!index) {
		index = new Map()
		counts.set(project.root, index)
	}
	const file = projectFiles.chapter(ref)
	const cached = index.get(file.path)
	if (cached?.revision === revision) return cached.count
	const count = project
		.readOptional(file)
		.then((chapter) => chapter?.sceneIds.length ?? 0)
	index.set(file.path, { revision, count })
	const current = index
	void count.catch(() => {
		if (current.get(file.path)?.count === count) current.delete(file.path)
	})
	return count
}

export function invalidateChapterScenes(root: string, path?: string) {
	if (path === undefined) counts.delete(root)
	else if (path.endsWith('/chapter.json')) counts.get(root)?.delete(path)
}
