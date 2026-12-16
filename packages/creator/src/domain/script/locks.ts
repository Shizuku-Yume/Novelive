import type { DomainProject } from '../project'

export function chapterLockKey(workId: string, chapterId: string): string {
	return `chapter:${workId}:${chapterId}`
}

export function assetLockKey(workId: string, assetId: string): string {
	return `asset:${workId}:${assetId}`
}

export function withChapterWriteLock<T>(
	project: DomainProject,
	workId: string,
	chapterId: string,
	fn: () => Promise<T> | T,
): Promise<T> {
	return project.locks.withLock(chapterLockKey(workId, chapterId), fn)
}

export function withAssetWriteLock<T>(
	project: DomainProject,
	workId: string,
	assetId: string,
	fn: () => Promise<T> | T,
): Promise<T> {
	return project.locks.withLock(assetLockKey(workId, assetId), fn)
}

export function isChapterLocked(
	project: DomainProject,
	workId: string,
	chapterId: string,
): boolean {
	return project.locks.isLocked(chapterLockKey(workId, chapterId))
}

export function isAssetLocked(
	project: DomainProject,
	workId: string,
	assetId: string,
): boolean {
	return project.locks.isLocked(assetLockKey(workId, assetId))
}
