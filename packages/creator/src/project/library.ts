import { constants, existsSync } from 'node:fs'
import {
	access,
	lstat,
	mkdir,
	readdir,
	readFile,
	realpath,
	rename,
	rm,
	stat,
	writeFile,
} from 'node:fs/promises'
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { idPattern, projectFiles } from '@novelive/format/model'
import { type CacheCopyMemo, contentCopy } from '../cache-copy'
import { assertRealpathContained } from '../containment'
import { existing, isFsError, whenFree } from '../fs-error'
import { formatBinding, parseBinding } from './binding'
import { hasWorkStartedProduction } from './database'
import { Project } from './document'
import { chapterStates, isChapterPublished } from './publication'
import { resolveWorkMainVisualPath } from './series/main-visual'

export type LibraryWorkEntry = {
	workId: string
	title: string
	published: number
	chapters: number
	project: {
		directory: string
		seriesId: string
		seriesTitle: string
		volumeId: string
		volumeTitle: string
		volumeIndex: number
	}
	reviewPending: boolean
	imported: boolean
	lastActivityAt: number
	/**
	 * 作品主视觉（已生成时存在）：
	 * `src` 为缓存相对路径（界面经 `window.novelive.resourceUrl(mainVisual.src)`
	 * 转为 `novelive://cache/...` URL），`version` 为版本号（文件 mtimeMs / drawnAt），
	 * 主视觉重画后随之变化以刷新封面缓存。
	 */
	mainVisual?: {
		src: string
		version: number
	}
}

export type LibraryUnreadableEntry = {
	workId: string
	/** 绑定时刻记住的作品名（binding 损坏读不到工程时的行标题）；老绑定没有。 */
	title?: string
	directory: string | null
	reason:
		| 'missing-directory'
		| 'not-a-project'
		| 'work-not-found'
		| 'unreadable'
	message: string
}

async function readBinding(dataDir: string, workId: string) {
	const content = await existing(() =>
		readFile(join(bindingsDir(dataDir), workId), 'utf8'),
	)
	return content === undefined ? undefined : parseBinding(content)
}

class LibraryError extends Error {
	constructor(
		readonly code: 'not_found' | 'not-a-project' | 'work-not-found',
		message: string,
	) {
		super(message)
	}
}

function bindingsDir(dataDir: string) {
	return join(dataDir, 'projects')
}

async function readBindingTarget(dataDir: string, workId: string) {
	return (await readBinding(dataDir, workId))?.directory
}

/**
 * Last known activity of a work inside its project: the latest task or run
 * timestamp in project.db. Falls back to the binding-independent epoch 0 for
 * works production never touched (fresh import).
 */
function lastActivity(project: Project, workId: string): number {
	const row = project.database
		.prepare(
			`SELECT MAX(value) AS activity FROM (
				SELECT MAX(updated_at) AS value FROM work WHERE work_id = ?
				UNION ALL
				SELECT MAX(updated_at) AS value FROM chapter WHERE work_id = ?
				UNION ALL
				SELECT MAX(updated_at) AS value FROM session WHERE work_id = ?
			)`,
		)
		.get(workId, workId, workId) as { activity: number | null } | undefined
	return row?.activity ?? 0
}

async function isImportReviewPending(
	project: Project,
	workId: string,
): Promise<boolean> {
	const raw = await existing(() =>
		readFile(join(project.root, '.novelive', 'import-wizard.json'), 'utf8'),
	)
	if (!raw) return false
	try {
		const parsed: unknown = JSON.parse(raw)
		if (
			typeof parsed !== 'object' ||
			parsed === null ||
			!('reviewed' in parsed) ||
			parsed.reviewed !== false
		)
			return false
	} catch {
		return false
	}
	const report = await existing(() => project.read(projectFiles.importReport))
	if (!report) return false
	return !hasWorkStartedProduction(project.database, workId)
}

async function readWorkEntry(project: Project, workId: string) {
	const series = await project.read(projectFiles.series)
	for (const volumeId of series.volumeIds) {
		const volume = await project.read(projectFiles.volume(volumeId))
		if (!volume.workIds.includes(workId)) continue
		const work = await project.read(projectFiles.work(volumeId, workId))
		const states = chapterStates(project, workId)
		let published = 0
		for (const chapterId of work.chapterIds) {
			const hasScenes =
				states.size === 0 &&
				(
					await project.read(
						projectFiles.chapter({ volumeId, workId, chapterId }),
					)
				).sceneIds.length > 0
			if (isChapterPublished(states, chapterId, hasScenes)) published++
		}
		return { series, volume, volumeId, work, published }
	}
	return undefined
}

/**
 * Per-binding diagnosis: the binding file may be missing its target folder
 * (`missing-directory`), point at a folder that is no longer a project
 * (`not-a-project`), or open a project that no longer contains the work
 * (`work-not-found`, e.g. after a volume merge). Anything else that throws
 * while reading is `unreadable`. The library lists every broken binding
 * individually so the creator can relocate or remove it.
 */
async function diagnose(
	workId: string,
	target: string | undefined,
): Promise<LibraryUnreadableEntry> {
	const directory = target ?? null
	if (!target)
		return {
			workId,
			directory,
			reason: 'missing-directory',
			message: '绑定文件没有记录工程位置',
		}
	// 先 stat 再开工程：目录消失与「目录还在但工程文件缺失/损坏」在
	// Project.open 里都是 ENOENT/解析异常，不先 stat 就分不清——而创作者
	// 要拿的修复指引完全不同（搬回文件夹 vs 重新定位/找回工程）。
	const stats = await existing(() => stat(target))
	if (!stats)
		return {
			workId,
			directory,
			reason: 'missing-directory',
			message: '工程文件夹不存在（可能已被移动、重命名或删除）',
		}
	if (!stats.isDirectory())
		return {
			workId,
			directory,
			reason: 'not-a-project',
			message: '工程位置不是一个文件夹',
		}
	try {
		using project = await Project.open(target)
		const entry = await readWorkEntry(project, workId)
		if (!entry)
			return {
				workId,
				directory,
				reason: 'work-not-found',
				message: '工程中找不到这部作品（可能已并入其他卷）',
			}
		return {
			workId,
			directory,
			reason: 'unreadable',
			message: '作品文件无法读取',
		}
	} catch (error) {
		// 目录确实存在：缺的/不可读的是工程文件本身。series.json 或
		// project.db 压根不存在（ENOENT）说明这不是一个工程；两者都在却
		// 打不开（JSON 语法、SQLite 损坏）说明工程文件损坏——后者才是
		// 合同里 `unreadable` 存在的原因（IPC-07）。
		if (isFsError(error, 'ENOENT') || isFsError(error, 'ENOTDIR'))
			return {
				workId,
				directory,
				reason: 'not-a-project',
				message: '所选文件夹不是有效的工程',
			}
		return {
			workId,
			directory,
			reason: 'unreadable',
			message: '工程文件损坏或无法读取',
		}
	}
}

const mainVisualCopyMemos = new Map<string, CacheCopyMemo>()

async function resolveLibraryMainVisual(
	dataDir: string,
	project: Project,
	volumeId: string,
	workId: string,
): Promise<LibraryWorkEntry['mainVisual']> {
	const relPath = resolveWorkMainVisualPath(project, volumeId, workId)
	const absolutePath = join(project.root, relPath)
	const stats = await existing(() => stat(absolutePath))
	if (!stats?.isFile()) return undefined
	const cacheDir = join(dataDir, 'cache')
	let memo = mainVisualCopyMemos.get(cacheDir)
	if (!memo) {
		memo = new Map()
		mainVisualCopyMemos.set(cacheDir, memo)
	}
	const key = `${absolutePath}:${stats.mtimeMs}:${stats.size}`
	const memoized = memo.get(key)
	if (memoized && !existsSync(join(cacheDir, memoized))) memo.delete(key)
	const src = await contentCopy(
		memo,
		cacheDir,
		absolutePath,
		absolutePath,
		'.webp',
		() => project.readFile(relPath),
	)
	if (!src) return undefined
	return {
		src,
		version: Math.max(0, Math.floor(stats.mtimeMs)),
	}
}

export async function listLibrary(dataDir: string) {
	const bindings = bindingsDir(dataDir)
	const entries = await existing(() =>
		readdir(bindings, { withFileTypes: true }),
	)
	const files = (entries ?? []).filter((entry) => entry.isFile())
	// 逐绑定独立结算：一部读不了的作品不能拖垮整个书库列表，
	// 每条失败的绑定进入 unreadable 让创作者修复（LIB-1/IPC-07）。
	const settled = await Promise.allSettled(
		files.map(async ({ name: workId }) => {
			const binding = parseBinding(
				await readFile(join(bindings, workId), 'utf8'),
			)
			using project = await Project.open(binding.directory)
			const found = await readWorkEntry(project, workId)
			if (!found)
				throw new LibraryError('work-not-found', '工程中找不到这部作品')
			const { series, volume, volumeId, work, published } = found
			const reviewPending = await isImportReviewPending(project, workId)
			const mainVisual = await resolveLibraryMainVisual(
				dataDir,
				project,
				volumeId,
				workId,
			)
			const entry: LibraryWorkEntry = {
				workId,
				title: work.title,
				published,
				chapters: work.chapterIds.length,
				project: {
					directory: project.root,
					seriesId: series.seriesId,
					seriesTitle: series.title,
					volumeId,
					volumeTitle: volume.title,
					volumeIndex: series.volumeIds.indexOf(volumeId) + 1,
				},
				reviewPending,
				imported: Boolean(work.derivedFrom),
				lastActivityAt: lastActivity(project, workId),
				...(mainVisual ? { mainVisual } : {}),
			}
			return entry
		}),
	)
	const readable: LibraryWorkEntry[] = []
	const unreadable: LibraryUnreadableEntry[] = []
	for (const [index, result] of settled.entries()) {
		if (result.status === 'fulfilled') {
			readable.push(result.value)
			continue
		}
		const workId = files[index].name
		const binding = await readBinding(dataDir, workId)
		const diagnosed =
			result.reason instanceof LibraryError &&
			result.reason.code === 'work-not-found'
				? {
						workId,
						directory: binding?.directory ?? null,
						reason: 'work-not-found' as const,
						message: '工程中找不到这部作品（可能已并入其他卷）',
					}
				: await diagnose(workId, binding?.directory)
		unreadable.push({
			...(binding?.title ? { title: binding.title } : {}),
			...diagnosed,
		})
	}
	// 书库默认按最近活动排序：刚制作过、刚玩过的作品排在前面；
	// 从未开始制作的作品按书名的中文排序附后。
	readable.sort((a, b) =>
		b.lastActivityAt !== a.lastActivityAt
			? b.lastActivityAt - a.lastActivityAt
			: a.title.localeCompare(b.title, 'zh-CN'),
	)
	return { works: readable, unreadable }
}

const bindingId = new RegExp(idPattern)

async function libraryBinding(dataDir: string, workId: string) {
	if (!bindingId.test(workId))
		throw new LibraryError('not_found', '作品绑定标识无效')
	const root = bindingsDir(dataDir)
	await assertRealpathContained(
		dataDir,
		root,
		'书库绑定目录',
		() => new LibraryError('not_found', '书库绑定目录无效'),
		{ allowRootTarget: false },
	)
	const file = join(root, workId)
	if (!(await existing(() => lstat(file)))?.isFile())
		throw new LibraryError('not_found', '书库里没有这部作品')
	return { file, ...parseBinding(await readFile(file, 'utf8')) }
}

// 默认只忘掉指定作品，不要求其工程仍可打开。
export async function removeLibraryBinding(
	dataDir: string,
	workId: string,
	closeWork?: (workId: string) => Promise<void>,
) {
	const binding = await libraryBinding(dataDir, workId)
	await closeWork?.(workId)
	await rm(binding.file)
	return { directory: binding.directory }
}

export async function deleteLibraryProject(
	dataDir: string,
	workId: string,
	confirmedDirectory: string,
	closeWork: (workId: string) => Promise<void>,
	onRemoved: (workId: string) => void,
) {
	const binding = await libraryBinding(dataDir, workId)
	const target = binding.directory
	const invalid = () =>
		new LibraryError('not-a-project', '绑定位置不是可删除的有效工程文件夹')
	if (
		!isAbsolute(target) ||
		target.split(/[/\\]/).includes('..') ||
		!(await existing(() => lstat(resolve(target))))?.isDirectory()
	)
		throw invalid()
	const directory = await realpath(target)
	if (directory !== confirmedDirectory)
		throw new LibraryError(
			'not-a-project',
			'工程文件夹已变化，请重新确认删除位置。',
		)
	const appData = relative(directory, await realpath(dataDir))
	if (
		dirname(directory) === directory ||
		(!isAbsolute(appData) &&
			appData !== '..' &&
			!appData.startsWith(`..${sep}`))
	)
		throw invalid()

	const identity = await lstat(directory, { bigint: true })
	await assertRealpathContained(
		directory,
		join(directory, projectFiles.database),
		'工程数据库',
		invalid,
	)
	try {
		using project = await Project.open(directory)
		const found = await readWorkEntry(project, workId)
		if (!found || found.work.workId !== workId)
			throw new LibraryError('work-not-found', '绑定工程里没有这部作品')
	} catch (error) {
		if (error instanceof LibraryError) throw error
		throw new LibraryError('not-a-project', '无法验证工程内容，未删除文件。')
	}

	// 以真实目录为准，包含通过别名路径绑定的卷，也包含已无法打开的旧卷绑定。
	const related = async () => {
		const matches = [workId]
		const entries = await readdir(bindingsDir(dataDir), { withFileTypes: true })
		for (const entry of entries) {
			const id = entry.name
			if (id === workId || !entry.isFile() || !bindingId.test(id)) continue
			const path = await readBindingTarget(dataDir, id)
			if (
				path &&
				isAbsolute(path) &&
				(await existing(() => realpath(path))) === directory
			)
				matches.push(id)
		}
		return matches
	}
	const removedWorkIds = await related()
	for (const id of removedWorkIds) await closeWork(id)

	// 会话关闭可能耗时。绑定或目标在等候期间改变，就拒绝这次删除。
	const current = await lstat(directory, { bigint: true })
	if (
		!current.isDirectory() ||
		current.dev !== identity.dev ||
		current.ino !== identity.ino ||
		(await libraryBinding(dataDir, workId)).directory !== target ||
		(await realpath(target)) !== directory
	)
		throw new LibraryError('not-a-project', '绑定工程已变化，请重新确认')
	const latest = new Set(await related())
	if (
		latest.size !== removedWorkIds.length ||
		removedWorkIds.some((id) => !latest.has(id))
	)
		throw new LibraryError('not-a-project', '工程的书库绑定已变化，请重新确认')

	// 先删工程，文件系统拒绝时不忘任何绑定，也不发移除事件。
	await access(dirname(directory), constants.W_OK | constants.X_OK)
	await rm(directory, { recursive: true })
	for (const id of removedWorkIds) {
		await removeLibraryBinding(dataDir, id)
		onRemoved(id)
	}
	return removedWorkIds
}

/**
 * 重新定位：校验所选文件夹确实是包含这部作品的工程，然后重写绑定。
 * 校验失败时绑定保持原样。
 */
export async function relocateLibraryBinding(
	dataDir: string,
	workId: string,
	directory: string,
) {
	if (!(await readBindingTarget(dataDir, workId)))
		throw new LibraryError('not_found', '书库里没有这部作品')
	let title: string | undefined
	try {
		using project = await Project.open(directory)
		const found = await readWorkEntry(project, workId)
		if (!found)
			throw new LibraryError('work-not-found', '所选工程里没有这部作品')
		title = found.work.title
	} catch (error) {
		if (error instanceof LibraryError) throw error
		if (isFsError(error, 'ENOENT') || isFsError(error, 'ENOTDIR'))
			throw new LibraryError('not-a-project', '所选文件夹不是有效的工程')
		throw new LibraryError(
			'not-a-project',
			'所选文件夹不是有效的工程：无法读取工程文件',
		)
	}
	await writeBinding(dataDir, workId, directory, title)
	return { workId, directory }
}

/**
 * 原子写：临时文件 + rename，中途崩溃不会留下半个绑定文件。标题随行（第二行）：
 * 之后这条绑定不可读时，书库行仍显示作品名而不是裸 UUID。
 */
export async function writeBinding(
	dataDir: string,
	workId: string,
	directory: string,
	title?: string,
) {
	const file = join(bindingsDir(dataDir), workId)
	await mkdir(dirname(file), { recursive: true })
	const tmp = join(
		dataDir,
		`.binding-${workId}-${Math.random().toString(36).slice(2)}.tmp`,
	)
	await writeFile(tmp, formatBinding(directory, title))
	await whenFree(() => rename(tmp, file))
}

/**
 * 把已有工程放回书库：选工程文件夹，或装着许多工程的上级文件夹。
 * 书库里已经有、并且打得开的作品保持原位置。
 */
export async function openLibraryProjects(dataDir: string, directory: string) {
	const isProject = (path: string) =>
		existsSync(join(path, projectFiles.database))
	const folders = isProject(directory)
		? [directory]
		: (await readdir(directory, { withFileTypes: true }))
				.filter((entry) => entry.isDirectory())
				.map((entry) => join(directory, entry.name))
				.filter(isProject)
	const present = new Set(
		(await listLibrary(dataDir)).works.map(({ workId }) => workId),
	)
	const added: string[] = []
	let found = 0
	let failure: unknown
	for (const folder of folders) {
		try {
			using project = await Project.open(folder)
			const { volumeIds } = await project.read(projectFiles.series)
			for (const volumeId of volumeIds) {
				const { workIds } = await project.read(projectFiles.volume(volumeId))
				for (const workId of workIds) {
					found++
					if (present.has(workId)) continue
					const { title } = await project.read(
						projectFiles.work(volumeId, workId),
					)
					await writeBinding(dataDir, workId, folder, title)
					present.add(workId)
					added.push(workId)
				}
			}
		} catch (error) {
			failure = error
		}
	}
	if (!found) {
		if (failure) throw failure
		throw new LibraryError('not-a-project', '所选文件夹里没有工程')
	}
	return { added, found }
}
