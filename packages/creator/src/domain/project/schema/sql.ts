export const sqlList = (values: readonly string[]) =>
	values.map((value) => `'${value}'`).join(', ')
