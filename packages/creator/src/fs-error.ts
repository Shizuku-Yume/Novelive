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
