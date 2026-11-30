// packages/creator/src/fs-error.ts（creator 内部使用）
// apps/desktop/src/main/fs-error.ts（desktop main 使用，由窗口 05 负责）
// packages/format/src/fs-error.ts（format 使用，由窗口 06 负责）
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
