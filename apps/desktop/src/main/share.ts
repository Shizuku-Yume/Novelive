import {
	type ShareProgress,
	type ShareRequest,
	type ShareResponse,
	shareRequest,
} from '@novelive/creator/contract'
import { InstalledPackages } from '@novelive/creator/share/installed'
import {
	exportProject,
	importProject,
	previewExport,
} from '@novelive/creator/share/project'
import { openPackage, PackageCodecError } from '@novelive/format/package/codec'
import { app, type BrowserWindow, ipcMain, shell } from 'electron'
import type { FileProgressStore } from '../save-data'
import {
	type PackageWrites,
	packageProgressId,
} from '../save-data/package-writes'
import { isFsError } from './fs-error'
import { t } from './i18n'

// 宿主侧的书库成员变化（导入为工程注册新作品、卸载已安装包）不经过
// 创作端的命令管道，library.changed 事件只能由宿主代发——渲染端的
// 共享书库 store 按它防抖重读，新注册的工程即时出现在书库。
// 事件形状与创作端的 library.changed 完全一致（app/library 作用域）。
function emitLibraryChanged(
	window: () => BrowserWindow | undefined,
	workId: string,
) {
	const envelope = {
		seq: 0,
		scope: 'app',
		scopeId: 'library',
		at: new Date().toISOString(),
		event: { type: 'library.changed', payload: { workId } },
	}
	window()?.webContents.send('novelive:host-event', envelope)
}

export async function installShareIpc(
	window: () => BrowserWindow | undefined,
	store: FileProgressStore,
	writes: PackageWrites,
	takeOpenFile: () => string | null,
	hasOpenFiles: () => boolean,
) {
	const dataDir = app.getPath('userData')
	const library = await InstalledPackages.open(
		dataDir,
		app.getPath('documents'),
	)
	const versions = new Map(
		(await library.list()).map(({ workId, version }) => [
			packageProgressId(workId),
			version,
		]),
	)
	await store.recoverPackageMigration(
		(workId, version) => versions.get(workId) === version,
	)
	function allowed(event: Electron.IpcMainInvokeEvent) {
		const contents = window()?.webContents
		return (
			contents &&
			event.sender === contents &&
			event.senderFrame === contents.mainFrame
		)
	}
	let pending: Promise<unknown> = Promise.resolve()
	// 在途的长时间操作（导出 / 导入 / 导入为工程，SHR-1/2）：按 operationId
	// 注册 AbortController，cancel 操作真正中止在途读写。进度事件经
	// `novelive:share-progress` 推到渲染端，计数全部来自真实 zip 条目与字节。
	const operations = new Map<string, AbortController>()
	// 排在队列里尚未开始的操作的取消意图：cancel 绕过串行队列直达宿主，
	// 目标操作可能还排在另一个长操作后面、controller 尚未注册——
	// 不记住这次取消，等轮到它时它照跑不误，用户的取消点击就丢了。
	// 队列入队时检查这份名单，预取消的操作根本不进队列；
	// 已完成的操作在 untrack 时清除记录，operationId 复用不会被误伤。
	const preCancelled = new Set<string>()
	function emitProgress(progress: ShareProgress) {
		window()?.webContents.send('novelive:share-progress', progress)
	}
	function trackOperation(
		request: { operationId?: string },
		operation: ShareProgress['operation'],
	) {
		const controller = new AbortController()
		const noop = () => {}
		if (!request.operationId) return { controller, report: noop }
		const operationId = request.operationId
		operations.set(operationId, controller)
		return {
			controller,
			report: (
				stage: ShareProgress['stage'],
				entriesDone: number,
				entriesTotal: number | null,
				bytesDone: number | null = null,
				bytesTotal: number | null = null,
			) =>
				emitProgress({
					operationId,
					operation,
					stage,
					entriesDone,
					entriesTotal,
					bytesDone,
					bytesTotal,
				}),
		}
	}
	function untrackOperation(request: { operationId?: string }) {
		if (!request.operationId) return
		operations.delete(request.operationId)
		preCancelled.delete(request.operationId)
	}
	async function share(request: ShareRequest): Promise<ShareResponse> {
		try {
			switch (request.operation) {
				case 'previewExport':
					return {
						ok: true,
						result: {
							operation: request.operation,
							...(await previewExport(request)),
						},
					}
				case 'export': {
					const { controller, report } = trackOperation(request, 'export')
					try {
						return {
							ok: true,
							result: {
								operation: request.operation,
								works: await exportProject({
									...request,
									signal: controller.signal,
									onProgress: (done, total) => report('writing', done, total),
								}),
							},
						}
					} finally {
						untrackOperation(request)
					}
				}
				case 'inspectImport':
					return {
						ok: true,
						result: {
							operation: request.operation,
							...(await library.inspectPackage(request.packagePath)),
						},
					}
				case 'import': {
					const { controller, report } = trackOperation(request, 'import')
					try {
						const { installed: works, skipped } = await library.install(
							request.packagePath,
							request.approvedUpdates,
							request.packageId,
							async (migrations, publish) => {
								const workIds = migrations.map(({ workId }) => workId)
								await writes.stopAndDrain(workIds)
								try {
									await store.migrateAndPublish(
										migrations.map(
											({
												workId,
												installedVersion,
												incomingVersion,
												chapters,
											}) => ({
												workId: packageProgressId(workId),
												fromVersion: installedVersion,
												toVersion: incomingVersion,
												chapters,
											}),
										),
										publish,
									)
								} finally {
									writes.resume(workIds)
								}
							},
							(path) => shell.trashItem(path),
							{
								signal: controller.signal,
								onProgress: (done, total) => report('extracting', done, total),
								onCopy: (done, total) =>
									report('copying', 0, null, done, total),
							},
						)
						// 导入/更新已安装包后由宿主代发 library.changed，书库与侧栏缩略图即时刷新。
						for (const { workId } of works) emitLibraryChanged(window, workId)
						return {
							ok: true,
							result: {
								operation: request.operation,
								works,
								installed: works,
								skipped,
							},
						}
					} finally {
						untrackOperation(request)
					}
				}
				case 'importAsProject': {
					const { controller, report } = trackOperation(
						request,
						'importAsProject',
					)
					try {
						using archive = await openPackage(request.packagePath)
						const imported = await importProject(
							archive,
							request.destination,
							dataDir,
							{
								signal: controller.signal,
								onProgress: (done, total) => report('extracting', done, total),
							},
						)
						// 绑定已写进 dataDir/projects：创作端没有参与这条路径，
						// 由宿主代发 library.changed，书库即时出现新工程。
						for (const workId of imported.workIds)
							emitLibraryChanged(window, workId)
						return {
							ok: true,
							result: {
								operation: request.operation,
								...imported,
							},
						}
					} finally {
						untrackOperation(request)
					}
				}
				case 'cancel': {
					// 找不到在途操作不算错误：取消与完成可能竞态，诚实回报 found。
					// 目标还排在队列里（controller 尚未注册）时把取消意图记下来——
					// 轮到它时在队列入队处直接以 cancelled 回报，不会照跑不误。
					const controller = operations.get(request.operationId)
					if (controller) controller.abort()
					else preCancelled.add(request.operationId)
					return {
						ok: true,
						result: { operation: 'cancel', found: Boolean(controller) },
					}
				}
			}
		} catch (error) {
			const cause =
				error instanceof PackageCodecError && error.cause ? error.cause : error
			const reading =
				request.operation === 'inspectImport' ||
				request.operation === 'previewExport'
			const code =
				error instanceof PackageCodecError
					? error.code
					: reading
						? 'internal'
						: 'write_failed'
			const message =
				code === 'cancelled'
					? t('已取消。')
					: code === 'unsupported_format' || code === 'unsupported_reader'
						? t('此作品包需要更新版本的 Novelive。')
						: code === 'stale_import' ||
								code === 'stale_export' ||
								code === 'invalid_selection'
							? t('作品包或所选范围已变更，请重新检查。')
							: isFsError(cause, 'ENOSPC', 'EDQUOT')
								? t('存储空间不足，请释放空间或改用其他位置。')
								: isFsError(cause, 'EACCES', 'EPERM', 'EROFS')
									? reading || code === 'corrupt_package'
										? t('没有读取权限，请检查文件权限或重新选择。')
										: t('没有写入权限，请改用可写的位置。')
									: code === 'corrupt_package'
										? t('无法检查作品包，请重新选择。')
										: reading
											? t('无法读取工程或作品包，请检查原文件后重试。')
											: t('无法写入作品包或工程，请检查目标位置后重试。')
			return { ok: false, error: { code, message } }
		}
	}
	ipcMain.handle('novelive:share', (event, input: unknown) => {
		if (!allowed(event) || !shareRequest.check(input))
			throw new Error('Invalid work package request')
		// 取消必须绕过串行队列：它要中止的正是排在队列前面的那个操作。
		if (input.operation === 'cancel') return share(input)
		const result = pending.then(() => {
			// 排队期间到达的取消（cancel 绕过队列先行登记）：这个操作根本
			// 不该开始——不注册 controller、不动磁盘，直接以 cancelled 回报，
			// 与在途被取消的操作同一条契约收尾。
			if (
				'operationId' in input &&
				typeof input.operationId === 'string' &&
				preCancelled.has(input.operationId)
			) {
				preCancelled.delete(input.operationId)
				return {
					ok: false as const,
					error: { code: 'cancelled' as const, message: t('已取消。') },
				}
			}
			return share(input)
		})
		// Serialize share operations one at a time. The failure of one
		// operation is delivered to its own caller through `result` below —
		// the chain only needs to stay alive for the next operation, so the
		// rejection is observed (logged) here instead of breaking the queue.
		pending = result.catch((error: unknown) => {
			console.error('Novelive share operation failed', error)
		})
		return result
	})
	ipcMain.handle('novelive:installed-list', (event) => {
		if (!allowed(event)) throw new Error('Invalid work package request')
		return library.list()
	})
	ipcMain.handle(
		'novelive:installed-outline',
		(event, workId: unknown, version: unknown) => {
			if (
				!allowed(event) ||
				typeof workId !== 'string' ||
				typeof version !== 'number'
			)
				throw new Error('Invalid work package request')
			return pending.then(() => library.outline(workId, version))
		},
	)
	ipcMain.handle(
		'novelive:installed-chapter',
		(event, workId: unknown, version: unknown, chapterId: unknown) => {
			if (
				!allowed(event) ||
				typeof version !== 'number' ||
				typeof workId !== 'string' ||
				(chapterId !== undefined && typeof chapterId !== 'string')
			)
				throw new Error('Invalid work package request')
			// 章节读取排进同一条串行链：卸载（installed-remove）会拆掉安装
			// 目录，读到一半的章节撞上被挪走的文件就是播放器里的裸 ENOENT。
			// 读取很短，串行代价可忽略；失败留在自己的 result 上，不断链。
			const result = pending.then(() =>
				library.chapter(workId, version, chapterId),
			)
			pending = result.catch((error: unknown) => {
				console.error('Novelive share operation failed', error)
			})
			return result
		},
	)
	ipcMain.handle(
		'novelive:installed-remove',
		async (event, workId: unknown, version: unknown) => {
			if (
				!allowed(event) ||
				typeof workId !== 'string' ||
				typeof version !== 'number'
			)
				throw new Error('Invalid work package request')
			// 卸载排队进同一条串行链：不能在导入迁移存档到一半时拆掉安装目录。
			const result = pending.then(async () => {
				const outcome = await library.uninstall(workId, version, (path) =>
					shell.trashItem(path),
				)
				// 卸载改动的是书库成员（导入的作品），由宿主代发 library.changed。
				emitLibraryChanged(window, workId)
				return outcome
			})
			pending = result.catch((error: unknown) => {
				console.error('Novelive share operation failed', error)
			})
			return result
		},
	)
	ipcMain.handle('novelive:take-open-package', (event) => {
		if (!allowed(event)) throw new Error('Invalid work package request')
		return takeOpenFile()
	})
	ipcMain.handle('novelive:has-open-package', (event) => {
		if (!allowed(event)) throw new Error('Invalid work package request')
		return hasOpenFiles()
	})
	return library
}
