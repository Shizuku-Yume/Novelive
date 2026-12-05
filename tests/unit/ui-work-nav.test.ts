import { describe, expect, it } from 'vitest'
import type { LibraryWork } from '../../packages/ui/src/shell/library-store'
import {
	packageMemoryStale,
	parsePackageMemoryRef,
	projectMemoryStale,
	resolvePackageMemory,
	workNavDisabledReason,
} from '../../packages/ui/src/shell/work-nav'

const identity = (key: string) => key

function work(overrides: Partial<LibraryWork> = {}): LibraryWork {
	return {
		workId: 'w1',
		title: '夜航',
		published: 0,
		chapters: 0,
		reviewPending: false,
		imported: false,
		lastActivityAt: 0,
		...overrides,
	}
}

describe('workNavDisabledReason (NAV-1)', () => {
	it('disables play with a reason when nothing is published', () => {
		expect(workNavDisabledReason('play', work(), true, identity)).toBe(
			'这部作品还没有已发布的章节',
		)
	})

	it('enables play once a chapter is published', () => {
		expect(
			workNavDisabledReason(
				'play',
				work({ published: 1, chapters: 3 }),
				true,
				identity,
			),
		).toBeUndefined()
	})

	it('disables editor and bible while the work has no chapters at all', () => {
		for (const route of ['editor', 'bible'] as const)
			expect(workNavDisabledReason(route, work(), true, identity)).toBe(
				'这部作品还没有章节，开始制作后这里才能用',
			)
	})

	it('does not disable editor/bible while the library is still loading', () => {
		// 加载中按 0 章禁用会闪烁：worksLoaded=false 时保持可用。
		for (const route of ['editor', 'bible'] as const)
			expect(
				workNavDisabledReason(route, work(), false, identity),
			).toBeUndefined()
	})

	it('keeps overview and production always reachable', () => {
		for (const route of ['work', 'production'] as const)
			expect(
				workNavDisabledReason(route, work(), true, identity),
			).toBeUndefined()
	})

	it('enables everything for a work with chapters and publications', () => {
		const ready = work({ published: 2, chapters: 5 })
		for (const route of [
			'work',
			'play',
			'production',
			'editor',
			'bible',
		] as const)
			expect(
				workNavDisabledReason(route, ready, true, identity),
			).toBeUndefined()
	})

	it('never disables nav for an unknown work (stale recent id)', () => {
		// 找不到作品时导航整体不渲染（showWork 把关），这里不额外禁用。
		expect(
			workNavDisabledReason('play', undefined, true, identity),
		).toBeUndefined()
	})
})

describe('projectMemoryStale (NAV-3)', () => {
	it('does not treat a first-load error as evidence the work is gone', () => {
		// 首次 library.list 失败（error 态、works 为空）是瞬时故障：
		// 书库还没 ready，绝不能据此清掉「最近打开」的记忆——NAV-3
		// 只在作品确定消失（移除、卷合并丢弃）时清理。
		expect(projectMemoryStale('w1', [], false)).toBe(false)
	})

	it('clears the memory once a ready library no longer lists the work', () => {
		expect(projectMemoryStale('w1', [work({ workId: 'w2' })], true)).toBe(true)
	})

	it('never treats a package ref as stale project memory (transitional render)', () => {
		// 切换菜单写入 `package:<id>:<ver>` 后、导航落地前的过渡窗口里，
		// 路由仍指向旧作品、书库自然不含包作品——包记忆的存废只看
		// 已安装列表（packageMemoryStale），这里误判 true 会把刚写入的
		// 记忆连同侧边栏作品分区一起抹掉（prototype-parity 回归）。
		expect(projectMemoryStale('package:w9:3', [], true)).toBe(false)
		expect(projectMemoryStale('package:w9:3', [work()], true)).toBe(false)
	})

	it('keeps the memory while the work is still listed', () => {
		expect(projectMemoryStale('w1', [work()], true)).toBe(false)
	})
})

describe('packageMemoryStale (NAV-3 package refs)', () => {
	const ref = { workId: 'w1', version: '3' }

	it('parses package:<workId>:<version> refs', () => {
		expect(parsePackageMemoryRef('package:w1:3')).toEqual(ref)
		expect(parsePackageMemoryRef('w1')).toBeUndefined()
	})

	it('does not treat an unloaded package list as evidence', () => {
		// 与书库的 ready 门控同一原则：列表还没读成功时，
		// 空数组只是「不知道」，不是「已卸载」。
		expect(packageMemoryStale(ref, [], false)).toBe(false)
	})

	it('clears the memory when the work is no longer installed at all', () => {
		// 卸载后 ref 再也解析不到作品，不能留成死链。
		expect(packageMemoryStale(ref, [], true)).toBe(true)
		expect(packageMemoryStale(ref, [{ workId: 'w2', version: 3 }], true)).toBe(
			true,
		)
	})

	it('does not treat a replaced version as stale — it resolves to the installed version', () => {
		// 同 workId 以别的版本替换安装时（docs/ux.md 版本更新），作品还在：
		// 记忆不算 stale，resolvePackageMemory 把它解析到已安装版本。
		expect(packageMemoryStale(ref, [{ workId: 'w1', version: 4 }], true)).toBe(
			false,
		)
	})

	it('keeps the memory while the exact version is still installed', () => {
		expect(packageMemoryStale(ref, [{ workId: 'w1', version: 3 }], true)).toBe(
			false,
		)
	})
})

describe('resolvePackageMemory (NAV-3 version resolution)', () => {
	const ref = { workId: 'w1', version: '3' }

	it('resolves an older remembered version to the installed version', () => {
		// 版本更新替换安装后，`package:w1:1` 的记忆深链到已安装的 v2，
		// 而不是死在旧版本字符串上。
		const installed = { workId: 'w1', version: 2 }
		expect(
			resolvePackageMemory({ workId: 'w1', version: '1' }, [installed]),
		).toEqual({
			installed,
			exact: false,
		})
	})

	it('reports an exact hit when the remembered version is the installed one', () => {
		const installed = { workId: 'w1', version: 3 }
		expect(resolvePackageMemory(ref, [installed])).toEqual({
			installed,
			exact: true,
		})
	})

	it('returns nothing once the work is uninstalled', () => {
		expect(resolvePackageMemory(ref, [])).toBeUndefined()
		expect(
			resolvePackageMemory(ref, [{ workId: 'w2', version: 3 }]),
		).toBeUndefined()
	})
})
