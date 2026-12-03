import { msg } from '../i18n'
import type { LibraryWork } from './library-store'

/**
 * NAV-3 的「最近打开」记忆何时算 stale。这是领域判断而不是渲染细节，
 * 壳层两处清理效果（工程作品、作品包）共用同一套事实门槛：
 * 只有成功读到完整事实（书库 ready / 已安装列表加载成功）才算
 * 「知道它还在不在」——首次拉取失败是瞬时故障，error 态的空数组
 * 绝不能当作「作品没了」的证据清空用户记忆。
 */
export function projectMemoryStale(
	recentWorkId: string,
	works: readonly LibraryWork[],
	libraryReady: boolean,
): boolean {
	if (!libraryReady) return false
	return !works.some((item) => item.workId === recentWorkId)
}

/** 作品包的记忆格式是 `package:<workId>:<version>`，版本必须精确匹配。 */
export function parsePackageMemoryRef(ref: string) {
	const match = ref.match(/^package:([^:]+):(.+)$/)
	return match ? { workId: match[1], version: match[2] } : undefined
}

/**
 * 包记忆的 stale 判断：卸载后 ref 永远匹配不上，留着只会在同 workId
 * 以别的版本重装时复活一条指向旧版本的死链——所以匹配必须带版本号，
 * 只有 workId 相同而版本不同不算存活。
 */
export function packageMemoryStale(
	ref: { workId: string; version: string },
	packages: readonly { workId: string; version: number }[],
	packagesLoaded: boolean,
): boolean {
	if (!packagesLoaded) return false
	return !packages.some(
		(item) =>
			item.workId === ref.workId && item.version === Number(ref.version),
	)
}

export type WorkNavRoute = 'work' | 'play' | 'production' | 'editor' | 'bible'

/**
 * 作品分区导航按作品能力收口（NAV-1）：作品做不到的事不给死胡同链接，
 * 禁用项用 tooltip 说清原因。
 * - 游玩：没有已发布章节时点了也只能看空态；
 * - 编辑／设定集：还没有章节（导入后未开始制作）时编辑器与设定集都是空的。
 * 书库尚未加载完时（worksLoaded=false）不按 0 章禁用，避免加载中闪烁。
 */
export function workNavDisabledReason(
	route: WorkNavRoute,
	work: LibraryWork | undefined,
	worksLoaded: boolean,
	translate: (key: string) => string,
): string | undefined {
	if (!work) return undefined
	if (route === 'play' && work.published === 0)
		return translate(msg('这部作品还没有已发布的章节'))
	if (
		(route === 'editor' || route === 'bible') &&
		worksLoaded &&
		work.chapters === 0
	)
		return translate(msg('这部作品还没有章节，开始制作后这里才能用'))
	return undefined
}
