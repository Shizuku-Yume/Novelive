import { createHash, randomUUID } from 'node:crypto'
import { existsSync } from 'node:fs'
import {
	access,
	mkdir,
	readdir,
	readFile,
	rename,
	rm,
	unlink,
	writeFile,
} from 'node:fs/promises'
import { join } from 'node:path'
import {
	legacySaveGroups,
	migrationProgress,
	workProgress,
} from '@novelive/creator/contract'
import {
	corruptProgressMarker,
	type LegacySaveGroup,
	type PlaybackBeat,
	type ProgressMigrationInput,
	type ProgressMigrationResult,
	type ProgressStore,
	type SaveEntry,
	type SaveSlot,
	type StageSnapshot,
	saveThumbnail,
	type WorkProgress,
} from '@novelive/player/contract'
import { slotKey } from '@novelive/player/progress'
import { migrateProgress } from '@novelive/player/progress/migrations'
import sharp from 'sharp'
import { isFsError } from '../main/fs-error'

type ProgressFile = WorkProgress & { legacySaves?: readonly LegacySaveGroup[] }

function parseProgress(
	raw: string,
	schema: typeof workProgress | typeof migrationProgress = workProgress,
): ProgressMigrationResult {
	let file: ProgressFile
	try {
		file = JSON.parse(raw) as ProgressFile
	} catch (error) {
		if (!(error instanceof SyntaxError)) throw error
		throw new Error(corruptProgressMarker)
	}
	if (!file || typeof file !== 'object') throw new Error(corruptProgressMarker)
	const { legacySaves = [], ...progress } = file
	if (!schema.check(progress) || !legacySaveGroups.check(legacySaves))
		throw new Error(corruptProgressMarker)
	return { progress, legacySaves }
}
type StoredMigration = Omit<
	ProgressMigrationInput,
	'positions' | 'progress' | 'legacySaves'
> & {
	chapters: readonly (readonly PlaybackBeat[])[]
}
type MigrationBackup = Pick<
	StoredMigration,
	'workId' | 'fromVersion' | 'toVersion'
> & {
	stored: ProgressMigrationResult
}

function migratedProgress(
	{ chapters, ...update }: StoredMigration,
	stored: ProgressMigrationResult,
) {
	const positions = chapters.flatMap((chapter) =>
		chapter.flatMap(({ cue }) => (cue.kind === 'text' ? [cue.position] : [])),
	)
	const migrated = migrateProgress(
		{ ...update, ...stored, positions },
		chapters,
	)
	// 不可定位的旧槽会原样归档，写入前连同重建后的槽一起校验。
	if (
		!workProgress.check(migrated.progress) ||
		!legacySaveGroups.check(migrated.legacySaves)
	)
		throw new Error(corruptProgressMarker)
	return migrated
}

export class FileProgressStore implements ProgressStore {
	private pending: Promise<unknown> = Promise.resolve()
	private readonly journaledWorks = new Set<string>()

	constructor(private readonly userData: string) {}

	private directory(workId: string): string {
		return join(
			this.userData,
			'player-progress',
			createHash('sha256').update(workId).digest('hex'),
		)
	}

	private enqueue<T>(run: () => Promise<T>): Promise<T> {
		const result = this.pending.then(run)
		// Serialize all store operations one at a time. A failed operation
		// reports to its own caller through `result`; the chain must stay
		// alive for the next operation, so the rejection is observed (logged)
		// here instead of breaking the queue.
		this.pending = result.catch((error: unknown) => {
			console.error('Novelive save-data operation failed', error)
		})
		return result
	}

	private checkWritable(workId: string) {
		if (this.journaledWorks.has(workId))
			throw new Error('Restart Novelive to recover this work’s saves')
	}

	private enqueueWrite<T>(workId: string, run: () => Promise<T>): Promise<T> {
		return this.enqueue(() => {
			this.checkWritable(workId)
			return run()
		})
	}

	async load(workId: string): Promise<WorkProgress | null> {
		await this.pending
		return (await this.read(workId))?.progress ?? null
	}

	private async read(
		workId: string,
		schema: typeof workProgress | typeof migrationProgress = workProgress,
	): Promise<ProgressMigrationResult | null> {
		try {
			return parseProgress(
				await readFile(join(this.directory(workId), 'progress.json'), 'utf8'),
				schema,
			)
		} catch (error) {
			if (isFsError(error, 'ENOENT')) return null
			throw error
		}
	}

	rebuild(workId: string): Promise<void> {
		return this.enqueueWrite(workId, async () => {
			const directory = this.directory(workId)
			const original = await readFile(join(directory, 'progress.json'))
			try {
				parseProgress(original.toString('utf8'))
				throw new Error('Progress no longer needs rebuilding')
			} catch (error) {
				if (
					!(error instanceof Error) ||
					error.message !== corruptProgressMarker
				)
					throw error
			}
			await writeFile(
				join(directory, `progress-corrupt-${randomUUID()}.json`),
				original,
				{
					flag: 'wx',
				},
			)
			await this.write(workId, {
				progress: { mainline: null, read: [], saves: [] },
				legacySaves: [],
			})
		})
	}

	private async write(
		workId: string,
		{ progress, legacySaves }: ProgressMigrationResult,
	): Promise<void> {
		const slots = progress.saves.map((entry) => slotKey(entry.slot))
		if (new Set(slots).size !== slots.length) throw new Error('存档槽位重复')
		const directory = this.directory(workId)
		await mkdir(directory, { recursive: true })
		const temporary = join(directory, `${randomUUID()}.tmp`)
		const file = legacySaves.length ? { ...progress, legacySaves } : progress
		await writeFile(temporary, JSON.stringify(file), 'utf8')
		await rename(temporary, join(directory, 'progress.json'))
	}

	private get migrationJournal() {
		return join(this.userData, 'player-progress', 'pending-package-update.json')
	}

	private async restoreMigration(backups: readonly MigrationBackup[]) {
		for (const { workId, stored } of backups) await this.write(workId, stored)
	}

	private async clearMigrationJournal() {
		await rm(this.migrationJournal, { force: true })
		this.journaledWorks.clear()
	}

	recoverPackageMigration(
		hasVersion: (workId: string, version: number) => boolean,
	) {
		return this.enqueue(async () => {
			let backups: MigrationBackup[]
			try {
				backups = JSON.parse(await readFile(this.migrationJournal, 'utf8'))
			} catch (error) {
				if (isFsError(error, 'ENOENT')) return
				throw error
			}
			for (const { workId } of backups) this.journaledWorks.add(workId)
			if (
				!backups.every(({ workId, toVersion }) => hasVersion(workId, toVersion))
			) {
				if (
					!backups.every(({ workId, fromVersion }) =>
						hasVersion(workId, fromVersion),
					)
				)
					throw new Error(
						'Package migration journal does not match the installed library',
					)
				await this.restoreMigration(backups)
			}
			await this.clearMigrationJournal()
		})
	}

	save(workId: string, progress: WorkProgress): Promise<void> {
		const copy = structuredClone(progress)
		return this.enqueueWrite(workId, async () => {
			const stored = await this.read(workId)
			await this.write(workId, {
				progress: copy,
				legacySaves: stored?.legacySaves ?? [],
			})
		})
	}

	migrate(input: StoredMigration): Promise<ProgressMigrationResult> {
		const update = structuredClone(input)
		return this.enqueueWrite(update.workId, async () => {
			const stored = await this.read(update.workId, migrationProgress)
			if (!stored)
				return {
					progress: { mainline: null, read: [], saves: [] },
					legacySaves: [],
				}
			const migrated = migratedProgress(update, stored)
			await this.write(update.workId, migrated)
			return migrated
		})
	}

	migrateAndPublish(
		inputs: readonly StoredMigration[],
		publish: () => Promise<void>,
	) {
		const updates = structuredClone(inputs)
		return this.enqueue(async () => {
			const backups: MigrationBackup[] = []
			const migrated: Array<[string, ProgressMigrationResult]> = []
			for (const update of updates) {
				const { workId, fromVersion, toVersion } = update
				this.checkWritable(workId)
				const stored = await this.read(workId, migrationProgress)
				if (!stored) continue
				backups.push({ workId, fromVersion, toVersion, stored })
				migrated.push([workId, migratedProgress(update, stored)])
			}
			if (!backups.length) return publish()
			const journal = this.migrationJournal
			const temporary = `${journal}.tmp`
			try {
				await access(journal)
			} catch (error) {
				if (!isFsError(error, 'ENOENT')) throw error
			}
			// A leftover journal means a previous migration never finished
			// recovery; writing a new one over it would lose its backups.
			if (existsSync(journal))
				throw new Error('A previous package migration requires recovery')
			await writeFile(temporary, JSON.stringify(backups), 'utf8')
			await rename(temporary, journal)
			for (const { workId } of backups) this.journaledWorks.add(workId)
			try {
				for (const [workId, stored] of migrated)
					await this.write(workId, stored)
				await publish()
			} catch (error) {
				try {
					await this.restoreMigration(backups)
					await this.clearMigrationJournal()
				} catch (rollbackError) {
					throw new AggregateError(
						[error, rollbackError],
						'Save migration rollback failed',
					)
				}
				throw error
			}
			await this.clearMigrationJournal()
		})
	}

	async loadLegacySaves(workId: string): Promise<readonly LegacySaveGroup[]> {
		await this.pending
		return (await this.read(workId))?.legacySaves ?? []
	}

	deleteLegacySave(
		workId: string,
		version: number,
		slot: SaveSlot,
	): Promise<void> {
		const name = slotKey(slot)
		return this.enqueueWrite(workId, async () => {
			const stored = await this.read(workId)
			if (!stored) return
			const legacySaves = stored.legacySaves
				.map((group) =>
					group.version === version
						? {
								...group,
								saves: group.saves.filter(
									(entry) => slotKey(entry.slot) !== name,
								),
							}
						: group,
				)
				.filter((group) => group.saves.length > 0)
			const remaining = { ...stored, legacySaves }
			await this.write(workId, remaining)
			await this.cleanThumbnails(workId, remaining)
		})
	}

	deleteSlot(workId: string, slot: SaveSlot): Promise<void> {
		const name = slotKey(slot)
		return this.enqueueWrite(workId, async () => {
			const stored = await this.read(workId)
			if (!stored) return
			const remaining: ProgressMigrationResult = {
				...stored,
				progress: {
					...stored.progress,
					saves: stored.progress.saves.filter(
						(entry) => slotKey(entry.slot) !== name,
					),
				},
			}
			await this.write(workId, remaining)
			await this.cleanThumbnails(workId, remaining)
		})
	}

	renameSlot(workId: string, slot: SaveSlot, label: string): Promise<void> {
		const name = slotKey(slot)
		// 按码点截断而非 UTF-16 码元：slice(0, 60) 会把第 60 个位置上的
		// 代理对劈开（一个 emoji 占两个码元），落盘的半截代理渲染成
		// U+FFFD——粘贴进来的长标签或契约直达调用都会撞上。
		const trimmed = [...label.trim()].slice(0, 60).join('')
		return this.enqueueWrite(workId, async () => {
			const stored = await this.read(workId)
			if (!stored) return
			const remaining: ProgressMigrationResult = {
				...stored,
				progress: {
					...stored.progress,
					saves: stored.progress.saves.map((entry) => {
						if (slotKey(entry.slot) !== name) return entry
						const next = { ...entry }
						if (trimmed) next.label = trimmed
						else delete next.label
						return next
					}),
				},
			}
			await this.write(workId, remaining)
		})
	}

	private async cleanThumbnails(
		workId: string,
		{ progress, legacySaves }: ProgressMigrationResult,
	): Promise<void> {
		const referenced = new Set(progress.saves.map((save) => save.thumbnailRef))
		for (const group of legacySaves)
			for (const save of group.saves) referenced.add(save.thumbnailRef)
		const directory = this.directory(workId)
		// Orphan collection is best-effort cleanup trailing the committed
		// write above: the save itself has already succeeded when this runs,
		// so a failure here leaves stray files behind rather than rejecting a
		// committed save — every step is logged instead of propagated.
		const files = await readdir(directory).catch((error: unknown) => {
			console.error(
				'Novelive thumbnail cleanup could not list the save directory',
				error,
			)
			return []
		})
		for (const file of files) {
			if (file.endsWith('.webp') && !referenced.has(file))
				await unlink(join(directory, file)).catch((error: unknown) => {
					console.error(
						'Novelive thumbnail cleanup could not remove an orphan',
						error,
					)
				})
		}
	}

	saveSlot(
		workId: string,
		slot: SaveSlot,
		snapshot: StageSnapshot,
		stageCapture: Uint8Array,
	): Promise<SaveEntry> {
		const name = slotKey(slot)
		const captured = structuredClone({ slot, snapshot, stageCapture })
		return this.enqueueWrite(workId, async () => {
			const image = await sharp(captured.stageCapture)
				.resize(saveThumbnail.width, saveThumbnail.height, { fit: 'cover' })
				.webp()
				.toBuffer()
			const thumbnailRef = `${createHash('sha256').update(image).digest('hex')}.webp`
			await mkdir(this.directory(workId), { recursive: true })
			const thumbnailPath = join(this.directory(workId), thumbnailRef)
			try {
				await access(thumbnailPath)
			} catch (error) {
				if (!isFsError(error, 'ENOENT')) throw error
				const temporary = join(this.directory(workId), `${randomUUID()}.tmp`)
				await writeFile(temporary, image, { flag: 'wx' })
				await rename(temporary, thumbnailPath)
			}
			const entry: SaveEntry = {
				slot: captured.slot,
				snapshot: captured.snapshot,
				savedAt: new Date().toISOString(),
				thumbnailRef,
			}
			const stored = (await this.read(workId)) ?? {
				progress: { mainline: null, read: [], saves: [] },
				legacySaves: [],
			}
			stored.progress.saves = [
				...stored.progress.saves.filter((save) => slotKey(save.slot) !== name),
				entry,
			]
			await this.write(workId, stored)
			await this.cleanThumbnails(workId, stored)
			return entry
		})
	}

	async thumbnail(workId: string, entry: SaveEntry): Promise<Buffer> {
		if (!/^[a-f0-9]{64}\.webp$/.test(entry.thumbnailRef))
			throw new Error('无效的缩略图引用')
		return readFile(join(this.directory(workId), entry.thumbnailRef))
	}
}

let desktopProgressStore: FileProgressStore | undefined

export async function createDesktopProgressStore(): Promise<FileProgressStore> {
	const { app } = await import('electron')
	await app.whenReady()
	desktopProgressStore ??= new FileProgressStore(app.getPath('userData'))
	return desktopProgressStore
}
