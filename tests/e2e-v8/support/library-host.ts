import { randomUUID } from 'node:crypto'
import { mkdir, rename } from 'node:fs/promises'
import { join, relative } from 'node:path'
import {
	playerProgressRequest,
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
import { slotKey } from '@novelive/player/progress'
import type { Page } from '@playwright/test'
import { FileProgressStore } from '../../../apps/desktop/src/save-data'
import { packageProgressId } from '../../../apps/desktop/src/save-data/package-writes'

// Browser-only transport for the actual package codec, installation, migration and disk progress.
// Never connected to the Electron path. No in-memory versions, success stubs or creator interception.
export async function bindLibraryHost(page: Page, data: string, root: string) {
	const docs = join(root, 'Documents')
	const trash = join(root, 'trash')
	await Promise.all([
		mkdir(docs, { recursive: true }),
		mkdir(trash, { recursive: true }),
	])
	const files: string[] = []
	const store = new FileProgressStore(data)
	const library = await InstalledPackages.open(data, docs)
	const operations = new Map<string, AbortController>()
	const move = (path: string) => rename(path, join(trash, randomUUID()))
	const check = (path: string) => {
		if (!path || relative(root, path).startsWith('..'))
			throw new Error('Outside test folder')
	}
	const share = async (req: ShareRequest): Promise<ShareResponse> => {
		if (!shareRequest.check(req)) throw new Error('Invalid request')
		if ('packagePath' in req) check(req.packagePath)
		if ('destination' in req) check(req.destination)
		if ('projectRoot' in req) check(req.projectRoot)
		if (req.operation === 'cancel') {
			const active = operations.get(req.operationId)
			active?.abort()
			return { ok: true, result: { operation: 'cancel', found: !!active } }
		}
		const controller = new AbortController()
		const operationId = 'operationId' in req ? req.operationId : undefined
		if (operationId) operations.set(operationId, controller)
		const notices: Promise<unknown>[] = []
		const progress = (p: ShareProgress) => {
			notices.push(
				page.evaluate(
					(value) =>
						window.dispatchEvent(
							new CustomEvent('share-progress', { detail: value }),
						),
					p,
				),
			)
		}
		try {
			const operation = req.operation
			if (req.operation === 'previewExport')
				return {
					ok: true,
					result: { operation: 'previewExport', ...(await previewExport(req)) },
				}
			if (req.operation === 'inspectImport')
				return {
					ok: true,
					result: {
						operation: 'inspectImport',
						...(await library.inspectPackage(req.packagePath)),
					},
				}
			const signal = controller.signal
			const onProgress = (entriesDone: number, entriesTotal: number | null) => {
				if (operationId)
					progress({
						operationId,
						operation: req.operation,
						stage: operation === 'export' ? 'writing' : 'extracting',
						entriesDone,
						entriesTotal,
						bytesDone: null,
						bytesTotal: null,
					})
			}
			if (req.operation === 'export')
				return {
					ok: true,
					result: {
						operation: 'export',
						works: await exportProject({ ...req, signal, onProgress }),
					},
				}
			if (req.operation === 'importAsProject') {
				const archive = await openPackage(req.packagePath)
				try {
					return {
						ok: true,
						result: {
							operation: 'importAsProject',
							...(await importProject(archive, req.destination, data, {
								signal,
								onProgress,
							})),
						},
					}
				} finally {
					archive[Symbol.dispose]()
				}
			}
			const result = await library.install(
				req.packagePath,
				req.approvedUpdates,
				req.packageId,
				(updates, publish) =>
					store.migrateAndPublish(
						updates.map(
							({ workId, installedVersion, incomingVersion, chapters }) => ({
								workId: packageProgressId(workId),
								fromVersion: installedVersion,
								toVersion: incomingVersion,
								chapters,
							}),
						),
						publish,
					),
				move,
				{
					signal,
					onProgress,
					onCopy: (bytesDone, bytesTotal) => {
						if (operationId)
							progress({
								operationId,
								operation: 'import',
								stage: 'copying',
								entriesDone: 0,
								entriesTotal: null,
								bytesDone,
								bytesTotal,
							})
					},
				},
			)
			return {
				ok: true,
				result: { operation: 'import', works: result.installed, ...result },
			}
		} catch (error) {
			const code =
				error instanceof PackageCodecError ? error.code : 'write_failed'
			return { ok: false, error: { code, message: String(error) } }
		} finally {
			if (operationId) operations.delete(operationId)
			await Promise.all(notices)
		}
	}
	await page.exposeFunction(
		'libraryHost',
		async (op: string, ...args: unknown[]) => {
			const [first, second, third] = args
			const id = String(first)
			const version = Number(second)
			switch (op) {
				case 'share':
					return share(first as ShareRequest)
				case 'pending':
					return files.length > 0
				case 'take':
					return files.shift() ?? null
				case 'list':
					return library.list()
				case 'outline':
					return library.outline(id, version)
				case 'chapter':
					return library.chapter(id, version, third as string | undefined)
				case 'remove':
					return library.uninstall(id, version, move)
			}
			if (op !== 'progress' || !playerProgressRequest.check(first))
				throw new Error(`Invalid host operation: ${op}`)
			const request = first
			if (request.operation === 'captureStage') {
				const shot = await page.screenshot({ clip: request.rect })
				return `data:image/png;base64,${shot.toString('base64')}`
			}
			const key = /^package:(\d+):([a-f0-9-]+)$/.exec(request.workId)
			if (key && !library.hasVersion(key[2], Number(key[1])))
				throw new Error('Work version changed')
			const work = key ? packageProgressId(key[2]) : request.workId
			switch (request.operation) {
				case 'save':
					return store.save(work, request.progress)
				case 'load':
					return store.load(work)
				case 'listLegacy':
					return store.loadLegacySaves(work)
				case 'deleteLegacy':
					return store.deleteLegacySave(work, request.version, request.slot)
				case 'thumbnail': {
					const save = (await store.load(work))?.saves.find(
						(entry) => slotKey(entry.slot) === slotKey(request.slot),
					)
					if (!save) throw new Error('Save slot is empty')
					return `data:image/webp;base64,${(await store.thumbnail(work, save)).toString('base64')}`
				}
				case 'deleteSlot':
					return store.deleteSlot(work, request.slot)
				case 'renameSlot':
					return store.renameSlot(work, request.slot, request.label)
				case 'saveSlot': {
					const clip = request.rect
					const viewport = page.viewportSize()
					if (
						!viewport ||
						clip.x + clip.width > viewport.width ||
						clip.y + clip.height > viewport.height
					)
						throw new Error('Capture rectangle is outside the viewport')
					return store.saveSlot(
						work,
						request.slot,
						request.snapshot,
						await page.screenshot({ clip }),
					)
				}
			}
		},
	)
	return files
}
