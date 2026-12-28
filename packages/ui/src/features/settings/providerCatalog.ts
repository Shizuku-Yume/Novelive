// 只把大小写和分隔符不同的 ID 视为近似，不猜版本号或命名空间。
function spelling(id: string) {
	return id.toLowerCase().replace(/[._-]/g, '-')
}

export type Catalog = (name: string) => { suggestion?: string } | undefined

export function providerCatalog(
	models: readonly { id: string }[],
): Catalog | undefined {
	if (!models.length) return undefined
	const ids = new Set<string>()
	const suggestions = new Map<string, string | undefined>()
	for (const { id } of models) {
		if (ids.has(id)) continue
		ids.add(id)
		const key = spelling(id)
		suggestions.set(key, suggestions.has(key) ? undefined : id)
	}
	return (name: string) => {
		const id = name.trim()
		if (!id || ids.has(id)) return undefined
		return { suggestion: suggestions.get(spelling(id)) }
	}
}
