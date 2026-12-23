import type { Scene } from './schema'

/**
 * 补上剧本里出场、但设定集没有收录的路人：先用剧本写的显示名，再用 nameOf，
 * 都没有时叫「路人」。路人不必建设定条目，也不能因此卡住编译和发布。
 */
export function withExtraSpeakers(
	names: Readonly<Record<string, string>>,
	scenes: readonly Scene[],
	nameOf: (id: string) => string | undefined,
): Record<string, string> {
	const all = { ...names }
	const extras = new Set<string>()
	for (const { lines } of scenes)
		for (const line of lines) {
			if (line.type !== 'text' || !line.speaker) continue
			if (Object.hasOwn(names, line.speaker)) continue
			extras.add(line.speaker)
			if (line.alias) all[line.speaker] ??= line.alias
		}
	for (const id of extras) all[id] ??= nameOf(id) ?? '路人'
	return all
}
