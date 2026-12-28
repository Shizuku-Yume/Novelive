import type { Scene, TextLine } from './schema'

// 旧阅读器把整段 as 当显示名，也能看见称呼和位置。只有完整分隔符表示声源。
export function readNameplate(name: string) {
	const explicit = /^(.+) · 〔([^〔〕]+)〕$/.exec(name)
	if (explicit)
		return { alias: explicit[1], voiceSource: { source: explicit[2] } }
	const implicit = /^〔([^〔〕]+)〕 · (.+)$/.exec(name)
	if (implicit)
		return { voiceSource: { source: implicit[1], fallback: implicit[2] } }
	return { alias: name }
}

export function nameplate(
	{ alias, voiceSource }: Pick<TextLine, 'alias' | 'voiceSource'>,
	name?: string,
) {
	if (!voiceSource) return alias ?? name
	const position = `〔${voiceSource.source}〕`
	// 只有写回剧本时才用前置方位区分别名；播放时始终先读人名。
	return alias || name
		? `${alias ?? name} · ${position}`
		: `${position} · ${voiceSource.fallback}`
}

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
