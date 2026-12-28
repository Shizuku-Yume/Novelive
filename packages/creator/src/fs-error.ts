import { setTimeout as sleep } from 'node:timers/promises'

export function isFsError(
	error: unknown,
	...codes: string[]
): error is NodeJS.ErrnoException {
	return (
		error instanceof Error &&
		'code' in error &&
		codes.includes(String(error.code))
	)
}

export function isStorageError(error: unknown): error is NodeJS.ErrnoException {
	return isFsError(
		error,
		'ENOSPC',
		'EIO',
		'EDQUOT',
		'EACCES',
		'EROFS',
		'EPERM',
		'EMFILE',
		'ENFILE',
	)
}

/** 提交后仍可由文件意图恢复的存储和路径错误。 */
export function isFileDeliveryError(error: unknown): boolean {
	return (
		isStorageError(error) ||
		isFsError(
			error,
			'EBUSY',
			'EEXIST',
			'EISDIR',
			'ENOENT',
			'ENOTDIR',
			'ENOTEMPTY',
			'ELOOP',
			'ENAMETOOLONG',
			'EFBIG',
			'EXDEV',
		)
	)
}

export async function existing<T>(
	read: () => Promise<T>,
): Promise<T | undefined> {
	try {
		return await read()
	} catch (error) {
		if (isFsError(error, 'ENOENT')) return undefined
		throw error
	}
}

/** Windows 不让覆盖或删除正被读取的文件；读完就放开，稍等再来，最多约 1.3 秒。 */
export async function whenFree<T>(run: () => T | Promise<T>): Promise<T> {
	for (let wait = 10; ; wait *= 2) {
		try {
			return await run()
		} catch (error) {
			if (
				process.platform !== 'win32' ||
				wait > 640 ||
				!isFsError(error, 'EPERM', 'EACCES', 'EBUSY')
			)
				throw error
		}
		await sleep(wait)
	}
}
