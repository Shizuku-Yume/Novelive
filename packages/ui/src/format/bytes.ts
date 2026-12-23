/** 文件大小：不足 1 MB 用 KB，其余用 MB，保留一位小数。 */
export function formatBytes(bytes: number, language: string): string {
	const large = bytes >= 1024 ** 2
	return new Intl.NumberFormat(language, {
		style: 'unit',
		unit: large ? 'megabyte' : 'kilobyte',
		maximumFractionDigits: large ? 1 : 0,
	}).format(bytes / (large ? 1024 ** 2 : 1024))
}
