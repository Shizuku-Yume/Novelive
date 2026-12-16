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
