import { msg } from '../i18n'
import type { LibraryWork } from './library-store'

/**
 * NAV-3 的「最近打开」记忆何时算 stale。这是领域判断而不是渲染细节，
 * 壳层两处清理效果（工程作品、作品包）共用同一套事实门槛：
 * 只有成功读到完整事实（书库 ready / 已安装列表加载成功）才算
 * 「知道它还在不在」——首次拉取失败是瞬时故障，error 态的空数组
 * 绝不能当作「作品没了」的证据清空用户记忆。
 *
 * `package:<workId>:<version>` 记忆不在此判断范围内：包作品的
 * 「还在不在」事实源是已安装列表而不是书库，交给 packageMemoryStale
 * 的专用清理效果。这里误判 true 会在导航的过渡渲染窗口（路由仍指向
 * 旧作品、记忆已写入包 ref）把刚写入的记忆抹掉。
 */
export function projectMemoryStale(
	recentWorkId: string,
	works: readonly LibraryWork[],
	libraryReady: boolean,
): boolean {
	if (!libraryReady) return false
	if (parsePackageMemoryRef(recentWorkId)) return false
	return !works.some((item) => item.workId === recentWorkId)
}

/** 作品包的记忆格式是 `package:<workId>:<version>`。 */
export function parsePackageMemoryRef(ref: string) {
	const match = ref.match(/^package:([^:]+):(.+)$/)
	return match ? { workId: match[1], version: match[2] } : undefined
}

/**
 * 包记忆解析到已安装版本：同 workId 的包以新版本替换安装后，记忆里的
 * 旧版本号解析到当前安装的那个版本（安装索引里一个 workId 只会有一条，
 * 更新即替换），深链跟随存活的作品而不是死在旧版本字符串上。
 * 只有 workId 整个不在已安装列表里才算 stale，由调用方清理记忆。
 */
export function resolvePackageMemory<
	T extends { workId: string; version: number },
>(
	ref: { workId: string; version: string },
	packages: readonly T[],
): { installed: T; exact: boolean } | undefined {
	const installed = packages.find((item) => item.workId === ref.workId)
	if (!installed) return undefined
	return {
		installed,
		// 记忆的版本号与安装版本一致才算精确命中；版本不同是「解析」，
		// 调用方据此把记忆重写为已安装版本，不再反复解析。
		exact: installed.version === Number(ref.version),
	}
}

/**
 * 包记忆的 stale 判断：卸载后（workId 整个不在已安装列表里）记忆
 * 再也解析不到作品，留着只会渲染不存在的导航。版本不同不算 stale——
 * 那是替换安装，resolvePackageMemory 会把它解析到已安装版本。
 * 列表还没成功加载过时（packagesLoaded=false）不当作证据。
 */
export function packageMemoryStale(
	ref: { workId: string; version: string },
	packages: readonly { workId: string; version: number }[],
	packagesLoaded: boolean,
): boolean {
	if (!packagesLoaded) return false
	return !packages.some((item) => item.workId === ref.workId)
}

export type WorkNavRoute = 'work' | 'play' | 'production' | 'editor' | 'bible'

/**
 * 作品分区导航按作品能力收口（NAV-1）：作品做不到的事不给死胡同链接，
 * 禁用项用 tooltip 说清原因。
 * - 游玩：没有已发布章节时点了也只能看空态；
 * - 编辑／设定集：还没有章节（导入后未开始制作）时编辑器与设定集都是空的。
 * 书库尚未加载完时（worksLoaded=false）不按 0 章禁用，避免加载中闪烁。
 *
 * 已发布计数的事实来源：书库行是防抖重拉的结果，章节刚发布（例如
 * 确认第一章的关口）时它可以落后 production.snapshot 几百毫秒——
 * 快照事件经 IPC 即时到达，是更新鲜的事实。已发布在一部作品里只增不减
 * （发布是终态），所以两者取较大者永远是最接近真相的答案：
 * 快照已经看到发布而书库还没追上时不误禁用，书库数更大（快照还没
 * 订阅到这部作品）时也不会误启用。
 */
export function workNavDisabledReason(
	route: WorkNavRoute,
	work: LibraryWork | undefined,
	worksLoaded: boolean,
	translate: (key: string) => string,
	snapshotPublished?: number,
): string | undefined {
	if (!work) return undefined
	const published = Math.max(work.published, snapshotPublished ?? 0)
	if (route === 'play' && published === 0)
		return translate(msg('这部作品还没有已发布的章节'))
	if (
		(route === 'editor' || route === 'bible') &&
		worksLoaded &&
		work.chapters === 0
	)
		return translate(msg('这部作品还没有章节，开始制作后这里才能用'))
	return undefined
}
