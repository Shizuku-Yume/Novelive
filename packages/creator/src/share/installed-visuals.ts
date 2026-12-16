import { existsSync } from 'node:fs'
import { readFile, stat } from 'node:fs/promises'
import { join } from 'node:path'
import { projectFiles } from '@novelive/format/model'
import { type CacheCopyMemo, contentCopy } from '../cache-copy'
import { assertRealpathContained, isProjectRelativePath } from '../containment'
import { existing } from '../fs-error'
import { Project, resolveWorkMainVisualPath } from '../project'

// 与 project/library.ts 同一种记忆化：`path:mtimeMs:size` 为键，
// 未变化的主视觉绝不重读重哈希（列表随书库页轮询反复调用）。
const mainVisualCopyMemos = new Map<string, CacheCopyMemo>()

/**
 * 解析一部已安装作品的主视觉：与书库封面同一条链路——
 * `resolveWorkMainVisualPath` 判定生效画风条目所有者层级下的
 * `assets/style/main-visual.webp`，内容寻址复制进 userData 缓存，
 * `version` 取文件 mtimeMs（重画/更新包重装后 mtime 与内容哈希都变，
 * 界面按版本 query 刷新缓存）。没有主视觉时返回 undefined，字段缺席。
 */
async function resolveInstalledMainVisual(
	root: string,
	relPath: string,
	cacheDir: string,
	memo: CacheCopyMemo,
): Promise<{ src: string; version: number } | undefined> {
	if (!isProjectRelativePath(relPath)) return undefined
	const absolutePath = join(root, ...relPath.split('/'))
	const stats = await existing(() => stat(absolutePath))
	if (!stats?.isFile()) return undefined
	const key = `${absolutePath}:${stats.mtimeMs}:${stats.size}`
	const memoized = memo.get(key)
	if (memoized && !existsSync(join(cacheDir, memoized))) memo.delete(key)
	const src = await contentCopy(
		memo,
		cacheDir,
		absolutePath,
		absolutePath,
		'.webp',
		async () => {
			await assertRealpathContained(root, absolutePath, relPath)
			return readFile(absolutePath)
		},
	)
	if (!src) return undefined
	return {
		src,
		version: Math.max(0, Math.floor(stats.mtimeMs)),
	}
}

export async function resolveInstalledMainVisuals(
	works: readonly { workId: string; installation: string }[],
	directory: string,
	dataDir: string,
	visualPaths: Map<string, Map<string, string>>,
) {
	const resolved = new Map<string, { src: string; version: number }>()
	const cacheDir = join(dataDir, 'cache')
	let memo = mainVisualCopyMemos.get(cacheDir)
	if (!memo) {
		memo = new Map()
		mainVisualCopyMemos.set(cacheDir, memo)
	}
	// 系列包的多部作品共享一份安装内容：每个安装目录只开一次工程并记忆
	// workId -> 主视觉相对路径（已安装目录不可变，卸载/替换时失效），
	// 后续列表重拉只 stat 主视觉文件而不再重开 SQLite。
	const installations = [...new Set(works.map((work) => work.installation))]
	await Promise.all(
		installations.map(async (installation) => {
			try {
				const root = join(directory, installation)
				const installationWorks = works.filter(
					(entry) => entry.installation === installation,
				)
				let workPaths = visualPaths.get(installation)
				if (!workPaths) {
					workPaths = new Map<string, string>()
					using project = await Project.open(root)
					const series = await project.read(projectFiles.series)
					const workToVolume = new Map<string, string>()
					for (const id of series.volumeIds) {
						const volume = await project.read(projectFiles.volume(id))
						for (const workId of volume.workIds) {
							if (!workToVolume.has(workId)) workToVolume.set(workId, id)
						}
					}
					for (const work of installationWorks) {
						const volumeId = workToVolume.get(work.workId)
						if (!volumeId) continue
						const relPath = await resolveWorkMainVisualPath(
							project,
							volumeId,
							work.workId,
						)
						workPaths.set(work.workId, relPath)
					}
					visualPaths.set(installation, workPaths)
				}
				for (const work of installationWorks) {
					const relPath = workPaths.get(work.workId)
					if (!relPath) continue
					const visual = await resolveInstalledMainVisual(
						root,
						relPath,
						cacheDir,
						memo,
					)
					if (visual) resolved.set(`${installation}:${work.workId}`, visual)
				}
			} catch (error) {
				// 主视觉是可选投影：安装目录损坏、工程读不了时字段缺席，
				// 列表本身绝不因此失败（与 library 逐绑定独立结算同一约定）。
				console.warn(
					`Could not resolve main visuals for installation ${installation}`,
					error,
				)
			}
		}),
	)
	return resolved
}
