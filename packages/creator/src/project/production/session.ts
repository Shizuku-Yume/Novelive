import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { formatVersion, projectFiles } from '@novelive/format/model'
import type { CommitApproval } from '../../chat/tools'
import {
	type CommandInput,
	creatorCommandError,
	type EventEnvelope,
	type ProductionSnapshot,
} from '../../contract'
import { withResourceLock } from '../../editor/history/storage'
import { isFsError } from '../../fs-error'
import {
	type IllustrationScreening,
	readImportWizard,
	screenImportedIllustrations,
	type WizardReport,
} from '../../import/wizard'
import type { ArtBible, VisualCandidates } from '../../pipeline/art'
import type { Candidate } from '../../pipeline/art/production'
import {
	ChapterScheduler,
	type ProductionWorker,
} from '../../scheduler/chapter'
import { readQueueWork } from '../../scheduler/work-queue'
import { existing } from '../../synthesis/patch'
import { withUsage } from '../../usage'
import { chapterImageBudget } from '../../usage/spend'
import { Project } from '../index'
import {
	chapterWorker,
	productionBible,
	productionModels,
} from '../production-worker.js'
import { cache, directory, identity } from './bindings'
import { crashPaused, fail } from './fail'
import { startPreparation } from './preparation'
import { workSpend } from './progress'
import { recoverProject } from './recovery'
import {
	persistPreparationStages,
	preparationSnapshot,
	readPreparationState,
	writePreparationState,
} from './state'
import type { Preparation, ProductionHost, ProductionSession } from './types'
import { admitVisual, approvedVisual, visualOwner } from './visual'

/**
 * Session assembly: open a project, wire the chapter scheduler to the work
 * queue, run the visual confirmation flow and expose the per-work command
 * surface (confirm/continue/retry/redo/pick/rewrite/redraw/adopt/asset).
 */
export async function open(
	host: ProductionHost,
	workId: string,
): Promise<ProductionSession> {
	const project = await Project.open(await directory(host, workId))
	let scheduler: ChapterScheduler | undefined
	try {
		await recoverProject(host, project)
		const link = await identity(project, workId)
		const { volumeId } = link
		const work = await project.read(projectFiles.work(volumeId, workId))
		const chapterTitles = Object.fromEntries(
			await Promise.all(
				work.chapterIds.map(async (chapterId) => [
					chapterId,
					(
						await project.read(
							projectFiles.chapter({ volumeId, workId, chapterId }),
						)
					).title,
				]),
			),
		)
		// 写手预设随作品设置走（PRD-7）：每次解析模型都重读 work.json，
		// 创作者在作品设置里换预设后，还没开始的任务用新预设。读取与
		// 写回（editor.saveSettings、Agent 提案）共用同一把 settings:
		// 资源锁，与 input.ts 的步骤输入组装同一粒度——刷新观测到的
		// 文档永远不会与一次进行中的写回交错。
		const settings = async () =>
			productionModels(
				host.config,
				(
					await withResourceLock(project, `settings:${workId}`, () =>
						project.read(projectFiles.work(volumeId, workId)),
					)
				).settings.writerPresetId,
				host.stages,
			)
		const models = await settings()
		const projectReplay = host.productionReplay(project)
		const {
			art,
			worker,
			setModels,
			setWork,
			rewriteScene,
			redraw,
			adoptImage,
			imageConcurrency,
		} = chapterWorker(
			project,
			volumeId,
			work,
			models,
			projectReplay,
			host.budget,
		)
		const service = art(host.shutdown.signal)
		const data = project.database
		// The idempotent open-path insert must order exactly like
		// registerWork's MAX+1: writing 0 for every work ties positions across
		// a series and the queue order then falls back to attach order until
		// the first manual move.
		data
			.prepare(
				`INSERT OR IGNORE INTO work (work_id, title, queue_pos, created_at)
				SELECT ?, ?, COALESCE(MAX(queue_pos), 0) + 1, ? FROM work`,
			)
			.run(workId, work.title, Date.now())
		const started = data
			.prepare('SELECT 1 FROM chapter WHERE work_id = ? LIMIT 1')
			.get(workId)
		let activePreparation: Preparation | undefined
		const progressSubscriptions = new WeakSet<Preparation>()
		const subscribeProgress = (preparation: Preparation) => {
			// Live surfaces (D3/spec rule 5): every counter mutation re-emits the
			// snapshot. Unit settles are seconds apart, so emit's synchronous
			// publish costs nothing; the queue event rides the same emission.
			if (progressSubscriptions.has(preparation)) return
			progressSubscriptions.add(preparation)
			preparation.progress.subscribe(() => {
				// Mirror the counters into the persisted row: a stopped/failed/crashed
				// preparation keeps its per-stage detail and spend windows across
				// restarts (PREP-6/COST-1). One small JSON write per unit settle —
				// units are seconds apart, so this never batches.
				persistPreparationStages(project, workId, preparation.progress.stages())
				if (!host.shutdown.signal.aborted) emit()
			})
		}
		async function prepare(resuming = false) {
			const currentModels = await settings()
			let preparation = host.preparations.get(project.root)
			while (preparation && !(await preparation.has(volumeId))) {
				// The dying run's own outcome is irrelevant here — it is being
				// evicted precisely because it cannot serve this volume (dead
				// controller or missing gate). Awaiting its settle must not
				// rethrow the corpse's rejection into the fresh launch, which
				// would misreport the restart as failed with the old run's error.
				await preparation.running.catch(() => {})
				if (host.preparations.get(project.root) === preparation)
					host.preparations.delete(project.root)
				preparation = host.preparations.get(project.root)
			}
			host.checkOpen()
			if (!preparation) {
				preparation = startPreparation(
					host,
					project.root,
					work.language,
					currentModels,
					resuming ? volumeId : undefined,
					(volumeReady) =>
						// Preparation streams bible entries per volume: every committed
						// synthesis batch already fired `synthesis`; finishing the volume
						// (or the whole preparation) invalidates again so surfaces drop
						// their preparing banner and reload the final state.
						host.notify?.bibleChanged(workId, volumeReady, 'preparation'),
				)
				host.preparations.set(project.root, preparation)
			}
			activePreparation = preparation
			subscribeProgress(preparation)
			return preparation
		}
		/**
		 * The preparation the session itself launched, captured the moment
		 * `prepare()` first resolves it — before any consumer can observe
		 * the run. `production.start`/`continue` await its underway boundary:
		 * the promise of the exact run this launch started, never a shared
		 * series neighbor's, so a start failure is attributed to the command
		 * that caused it (D2/IPC-17).
		 */
		let launchedUnderway: Promise<void> | undefined
		// Rejects the in-flight launch's underway boundary without touching the
		// persisted preparation state: a blocked preparation is honestly
		// 'blocked' (never 'failed'), yet the explicit continue must still
		// surface the prerequisite instead of hanging or resolving silent.
		let resolveLaunchedUnderway: (() => void) | undefined
		const pausedAfterCrash = crashPaused(project, workId)
		let continuing: Promise<ProductionSnapshot> | undefined
		let pool: VisualCandidates | undefined
		let visual: ProductionSnapshot['visual'] = null
		let confirmingVisual = false
		let admitted = false
		// One in-flight candidate-regeneration command per session; a second
		// invocation attaches to the same job instead of double-billing the
		// redraw. The controller is per command (never the shutdown signal):
		// production.stop aborts it as part of the honest stop.
		let regenerating:
			| { controller: AbortController; done: Promise<void> }
			| undefined
		// Volume preparation (chapter previews, synthesis, visual candidates)
		// takes minutes with real models. The session is admitted before it and
		// reports it through the snapshot instead of holding production.get.
		let preparing: Promise<void> | undefined
		let preparationController: AbortController | undefined
		let detachPreparationConsumer: (() => void) | undefined
		// The visual step this session is currently inside. Preparation stage
		// attribution cannot come from the shared progress reporter alone:
		// synthesis for later volumes is still running there while this work's
		// candidate batch is what actually failed, so the reporter would
		// misattribute the failure to synthesis.
		let visualStage: 'screening' | 'candidates' | undefined
		let summary = (
			await existing(() => project.read(projectFiles.skeleton(volumeId)))
		)?.overview
		const records: EventEnvelope[] = []
		const seen = new Set<string>()

		// Only the interactive-writing steps become chapter records; the
		// guard narrows the persisted free-form purpose string into the
		// contract's step union.
		function recordableStep(
			purpose: string,
		): 'write' | 'review' | 'stage' | 'draw' | undefined {
			return purpose === 'write' ||
				purpose === 'review' ||
				purpose === 'stage' ||
				purpose === 'draw'
				? purpose
				: undefined
		}

		function envelope<
			K extends 'production.chapterRecord' | 'production.snapshot',
		>(
			type: K,
			payload: Extract<EventEnvelope['event'], { type: K }>['payload'],
		): EventEnvelope {
			return {
				scope: 'work',
				scopeId: workId,
				seq: ++host.seq,
				at: new Date().toISOString(),
				event: { type, payload } as EventEnvelope['event'],
			}
		}
		function livePreparation() {
			return activePreparation ?? host.preparations.get(project.root)
		}

		function queuePreparation() {
			if (
				data
					.prepare('SELECT 1 FROM chapter WHERE work_id = ? LIMIT 1')
					.get(workId)
			)
				return undefined
			const persisted = readPreparationState(project, workId)
			if (
				!persisted ||
				persisted.status === 'idle' ||
				persisted.status === 'done'
			)
				return undefined
			const live = livePreparation()
			const aggregate = live?.progress.aggregate() ?? { done: 0, total: 0 }
			const activeStage = live?.progress.activeStage()
			return {
				status: persisted.status,
				...(activeStage ? { activeStage } : {}),
				done: aggregate.done,
				total: aggregate.total,
			}
		}

		function racePreparationAbort<T>(
			pending: Promise<T>,
			signal: AbortSignal,
		): Promise<T> {
			const abortError = () => ({
				code: 'cancelled',
				message: '制作准备已停止',
			})
			if (signal.aborted) return Promise.reject(abortError())
			const aborted = Promise.withResolvers<never>()
			signal.addEventListener('abort', () => aborted.reject(abortError()), {
				once: true,
			})
			return Promise.race([pending, aborted.promise])
		}

		function preparationFailureStage() {
			// The precise visual step wins over the shared reporter: synthesis
			// for later volumes is still running there when this work's
			// screening or candidate batch is what actually threw.
			if (visualStage) return visualStage
			const stages = livePreparation()?.progress.stages() ?? []
			return (
				stages.find((stage) => stage.status === 'failed')?.id ??
				stages.find((stage) => stage.status === 'running')?.id ??
				'preview'
			)
		}

		function snapshot(): ProductionSnapshot {
			const result = queue.snapshot(workId)
			// D5: before the chapter rows exist (preparation still running), the
			// chapter list is the work's full chapterIds in waiting state —
			// "暂无章节" is never honest for an imported work.
			const chapters = result.chapters.length
				? result.chapters
				: work.chapterIds.map((chapterId, index) => ({
						chapterId,
						status: 'waiting' as const,
						priority: index === 0,
					}))
			// The live reporter survives eviction from the host map (a failed run
			// deletes itself there) through the session-retained activePreparation —
			// exactly the failure/stop moments are when per-stage detail matters.
			const live = livePreparation()
			const persisted = readPreparationState(project, workId)
			const preparation = persisted
				? preparationSnapshot(
						project,
						workId,
						() => live?.progress.stages() ?? [],
					)
				: undefined
			return {
				...result,
				chapters,
				exportTarget: { projectRoot: project.root, volumeId },
				title: work.title,
				summary,
				chapterTitles,
				visual: result.phase === 'confirm-visual' ? visual : null,
				// COST-1: the whole work's cumulative spend — every usage row without
				// windows, preparation and chapter production alike, live on every
				// emission and honest after restarts.
				spend: workSpend(project, workId),
				...(preparation ? { preparation } : {}),
				...attentionFields(),
			}
		}
		// Review-exhausted base assets surface with their persisted candidates
		// (spec §4.6). The candidate files live in the project; display copies
		// are content-addressed into the cache directory, written once each.
		const attentionCopyMemo = new Map<string, string>()
		// Registry types are stable for this purpose: an entry never changes
		// type once registered. The parsed registry is memoized per session
		// and keyed on the file's content bytes, so repeat emissions cost one
		// small read (never a re-parse per attention row) while a rewritten
		// registry — a chapter draw registering new assets — invalidates
		// itself.
		const registryPath = 'assets/asset-registry.json'
		let registryMemo: { raw: string; types: Map<string, string> } | undefined
		function registryType(assetKey: string): string | undefined {
			let raw: string
			try {
				raw = readFileSync(join(project.root, registryPath)).toString('utf8')
			} catch (error) {
				// A work that never ran its art stage has no registry yet — the only
				// absence is the missing file. Anything else (read failure, invalid
				// JSON) propagates: the attention snapshot must not paper over it.
				if (isFsError(error, 'ENOENT')) return undefined
				throw error
			}
			if (registryMemo?.raw !== raw) {
				const registry = JSON.parse(raw) as {
					entries: { id: string; type: string }[]
				}
				registryMemo = {
					raw,
					types: new Map(registry.entries.map(({ id, type }) => [id, type])),
				}
			}
			return registryMemo.types.get(assetKey)
		}
		function attentionFields(): Pick<ProductionSnapshot, 'attention'> {
			const rows = project.database
				.prepare(
					`SELECT a.asset_key, a.kind, r.error_message AS issue,
						json_extract(r.meta, '$.attentionCandidates') AS candidates
					FROM asset a
					LEFT JOIN task t ON t.work_id = a.work_id AND t.kind = 'image' AND t.ref_id = a.asset_key
					LEFT JOIN run r ON r.run_id = t.run_id
					WHERE a.work_id = ? AND a.status = 'needs_attention'
					ORDER BY a.asset_key`,
				)
				.all(workId) as {
				asset_key: string
				kind: 'base' | 'variant' | 'cg'
				issue: string | null
				candidates: string | null
			}[]
			const attention = rows.flatMap((row) => {
				const stored: { id: string; path: string }[] = row.candidates
					? JSON.parse(row.candidates)
					: []
				const candidates = stored.flatMap((candidate) => {
					try {
						// Attention candidates are immutable once persisted, so the
						// content-addressed copy is memoized per session: repeat
						// emissions cost nothing after the first copy.
						const memoKey = `${workId}:${candidate.path}`
						let file = attentionCopyMemo.get(memoKey)
						if (!file) {
							const bytes = readFileSync(join(project.root, candidate.path))
							file = `production/${createHash('sha256').update(bytes).digest('hex')}.webp`
							const destination = join(host.cacheDir, file)
							if (!existsSync(destination)) {
								mkdirSync(dirname(destination), { recursive: true })
								writeFileSync(destination, bytes)
							}
							attentionCopyMemo.set(memoKey, file)
						}
						return [{ id: candidate.id, cachePath: file }]
					} catch (error) {
						// Narrow condition: the candidate file was manually deleted or
						// never materialized — the row drops out of the picker with a
						// visible warning; every other failure propagates.
						if (isFsError(error, 'ENOENT')) {
							console.warn(
								`Attention candidate missing on disk (${candidate.path}):`,
								error,
							)
							return []
						}
						throw error
					}
				})
				if (!candidates.length) return []
				// The precise asset kind lives in the registry (`type`); the
				// database only distinguishes base/variant/cg, and key shape is
				// not a reliable proxy (character bases and locations share the
				// two-segment shape).
				const type = registryType(row.asset_key)
				const kind: 'character' | 'location' | 'cg' =
					type === 'character' || type === 'expression'
						? 'character'
						: type === 'cg'
							? 'cg'
							: 'location'
				return [
					{
						assetId: row.asset_key,
						kind,
						issue: row.issue ?? '',
						candidates,
					},
				]
			})
			return attention.length ? { attention } : {}
		}
		function emit() {
			if (host.shutdown.signal.aborted) return
			const status = snapshot()
			host.workQueue.changed()
			// Image runs carry the longest, most failure-prone work of the
			// draw step; key them to the chapter whose task depends on them
			// so the per-chapter records show the draw step too (PROD-3). One
			// batched lookup per emit — a chapter's image fan-out makes a
			// per-run query quadratic over a long production.
			const imageOwner = new Map<string, string>()
			for (const row of data
				.prepare(
					`SELECT i.ref_id AS image, c.ref_id AS chapter FROM task_dep d
					JOIN task c ON c.task_id = d.task_id AND c.kind = 'chapter'
					JOIN task i ON i.task_id = d.depends_on AND i.kind = 'image'
					WHERE i.work_id = ? AND d.soft = 0
					ORDER BY c.seq`,
				)
				.all(workId) as { image: string; chapter: string }[])
				if (!imageOwner.has(row.image)) imageOwner.set(row.image, row.chapter)
			for (const run of queue.runLog(workId)) {
				const chapterId =
					run.kind === 'chapter' ? run.ref : imageOwner.get(run.ref)
				if (!chapterId) continue
				run.steps.forEach((step, index) => {
					const purpose = recordableStep(step.purpose)
					if (!purpose) return
					const key = `${run.runId}/${index}`
					if (seen.has(key)) return
					seen.add(key)
					const status =
						step.status === 'completed'
							? 'done'
							: step.status === 'cancelled'
								? 'cancelled'
								: 'failed'
					const event = envelope('production.chapterRecord', {
						workId,
						chapterId,
						step: purpose,
						status,
						...(step.errorKind ? { errorKind: step.errorKind } : {}),
						...(step.errorMessage ? { detail: step.errorMessage } : {}),
					})
					records.push(event)
					host.publish(event)
				})
			}
			host.publish(envelope('production.snapshot', status))
		}
		const chapterSteps: ProductionWorker = host.stages
			? {
					...worker,
					...(host.stages.includes('writing') ? {} : { write: async () => {} }),
					...(host.stages.includes('review') ? {} : { review: async () => {} }),
					...(host.stages.includes('art')
						? {}
						: {
								stage: async () => [],
								draw: async () => ({ status: 'drawn' }),
							}),
				}
			: worker
		const queue = new ChapterScheduler(data, chapterSteps, {
			imageConcurrency: models.image.concurrency,
			imageBudget: (id) => chapterImageBudget(data, id, host.currentBudget()),
			onChange: emit,
			onPublish: (publishedWorkId, chapterId) =>
				host.notify?.chapterChanged(publishedWorkId, chapterId, 'republish'),
			slot: {
				workId,
				granted: () => host.workQueue.granted(workId),
				enqueueFirst: () => host.workQueue.enqueueFirst(workId),
			},
		})
		scheduler = queue
		host.schedulers.add(queue)
		host.workQueue.attach(workId, {
			read: () =>
				admitted
					? readQueueWork(
							data,
							{
								link,
								title: work.title,
								projectDir: project.root,
							},
							queuePreparation(),
						)
					: null,
			busy: () => queue.busy,
			wake: () => queue.wake(),
			// Persisted queue order (QUE-2): positions live in the work row of
			// the project database and survive restarts.
			position: () =>
				(
					data
						.prepare('SELECT queue_pos AS pos FROM work WHERE work_id = ?')
						.get(workId) as { pos: number } | undefined
				)?.pos,
			move: (position) => {
				data
					.prepare('UPDATE work SET queue_pos = ? WHERE work_id = ?')
					.run(position, workId)
			},
		})
		async function refresh() {
			const next = await settings()
			host.checkOpen()
			setModels(next)
			// 同步换上新读出的 work：作品设置（输出分辨率等）对还没开始的
			// 任务生效，进行中的任务不受影响（PRD-7）。与 settings() 一样
			// 在 settings: 资源锁下读，与写回同一粒度。
			setWork(
				await withResourceLock(project, `settings:${workId}`, () =>
					project.read(projectFiles.work(volumeId, workId)),
				),
			)
			queue.setImageConcurrency(next.image.concurrency)
		}
		async function confirmSeriesVisual(
			...args: Parameters<typeof service.confirmVisual>
		) {
			const chosen = await art(host.shutdown.signal).confirmVisual(...args)
			if (!(await approvedVisual(project))) {
				const file = projectFiles.style({ level: 'series' })
				const document = await existing(() => project.read(file))
				await project.write(file, {
					...document,
					formatVersion,
					entries: [
						chosen,
						...(document?.entries ?? []).filter(({ id }) => id !== chosen.id),
					],
				})
			}
			host.visualChanged(project.root)
		}
		type ImportedScreening = IllustrationScreening
		/** Cache-copy one project file into the content-addressed cache the
		 * confirm page renders from. */
		const cacheCandidate = async ({
			id,
			cachePath,
		}: {
			id: string
			cachePath: string
		}) => ({
			id,
			cachePath: await cache(host, project, cachePath),
		})
		/** Snapshot visual shape from the pool and the screening result —
		 * shared between the initial preparation, a regeneration merge and
		 * the zero-cost restart rebuild: all three must present the exact
		 * same structure to the confirm page. */
		async function assembleVisual(
			currentPool: VisualCandidates,
			bible: ArtBible,
			imported: ImportedScreening | undefined,
			selectedIllustrations: readonly string[],
		): Promise<NonNullable<ProductionSnapshot['visual']>> {
			return {
				...(currentPool.mattingUnavailable ? { mattingUnavailable: true } : {}),
				...(currentPool.failedMainVisuals
					? { failedMainVisuals: currentPool.failedMainVisuals }
					: {}),
				...(imported && {
					importedIllustrations: {
						fallback: imported.fallback,
						...(imported.error ? { error: imported.error } : {}),
						selected: [...selectedIllustrations],
						recommended: imported.candidates
							.filter(({ recommended }) => recommended)
							.map(({ id }) => id),
						candidates: await Promise.all(
							imported.candidates.map(cacheCandidate),
						),
					},
				}),
				mainVisuals: await Promise.all(
					currentPool.mainVisuals.map(cacheCandidate),
				),
				supplemental: await Promise.all(
					currentPool.supplemental.map(cacheCandidate),
				),
				characters: await Promise.all(
					currentPool.characters.map(async (item) => {
						const character = bible.characters.find(
							({ id }) => id === item.characterId,
						)
						return {
							...item,
							characterName: character?.name,
							candidates: await Promise.all(
								item.candidates.map(cacheCandidate),
							),
						}
					}),
				),
			}
		}
		/** Imported illustrations the wizard selected join both candidate
		 * lists after assembly (the generated pool never contains them, but
		 * the confirm selection can pick them). */
		function mergeImportedIntoPool(
			currentPool: VisualCandidates,
			imported: ImportedScreening | undefined,
		) {
			if (!imported) return
			currentPool.mainVisuals.push(...imported.candidates)
			currentPool.supplemental.push(...imported.candidates)
		}
		const wizardReferences = async () => {
			const wizard = await readImportWizard(project)
			return {
				wizard,
				references: wizard.references.map((cachePath, i) => ({
					id: `reference-${i + 1}`,
					cachePath,
				})),
			}
		}
		/**
		 * Rebuild the confirm-visual pool after a restart parked at the gate
		 * — zero model cost. Every generated candidate file is deterministic
		 * (same path per candidate id), so the reassembled batch resolves all
		 * of them through the file-existence check without repainting a single
		 * image; a file genuinely missing (a batch that died mid-paint) fails
		 * the batch exactly like a fresh generation failure, and the caller
		 * falls through to a real preparation rerun.
		 */
		async function rebuildPoolFromDisk(signal: AbortSignal) {
			const bible = (await productionBible(project, volumeId, workId)).art
			const { wizard, references } = await wizardReferences()
			const report = (await project.read(
				projectFiles.importReport,
			)) as WizardReport
			const stored = report.illustrations ?? []
			// Illustration screening verdicts are journaled model calls: the
			// screening rerun resolves entirely from the journal (zero cost),
			// so the pool keeps its EPUB-derived candidates and references
			// exactly as the creator saw them before the restart.
			const imported = await withUsage(project, workId, 'draw', () =>
				screenImportedIllustrations(
					project,
					JSON.stringify(bible),
					() => host.config.resolveRoleModel('illustration-screening'),
					{ replay: projectReplay, signal },
					bible.characters
						.filter(
							({ major, firstSeenChapter }) =>
								major &&
								firstSeenChapter &&
								work.chapterIds.includes(firstSeenChapter),
						)
						.map(({ id }) => id),
				),
			)
			const characterReferences = new Map<
				string,
				{ id: string; cachePath: string }
			>()
			for (const candidate of imported?.candidates ?? []) {
				const { characterId } = candidate
				if (characterId && !characterReferences.has(characterId))
					characterReferences.set(characterId, candidate)
			}
			let rebuilt = await art(signal).candidates(
				bible,
				work.chapterIds,
				undefined,
				imported
					? references.filter(
							({ cachePath }) =>
								!wizard.selectedIllustrations.some(
									(id) => cachePath === `source/references/${id}.png`,
								),
						)
					: references,
				characterReferences.size ? characterReferences : undefined,
			)
			// Deterministic verification keyed on the candidate id, never the
			// path: generated candidates are deterministic per id, so an id
			// whose file no longer exists must not enter the pool. costume-epub
			// is content-keyed by its illustration hash — a stored illustration
			// proves the batch really assembled that character's costume group.
			// Non-generated entries (creator references, EPUB illustrations)
			// belong to the wizard flow and are never the batch's output.
			const missingIds = new Set<string>()
			const probe = async ({ id, cachePath }: Candidate) => {
				if (!cachePath.startsWith('candidates/')) return
				try {
					await project.statFile(cachePath)
				} catch (error) {
					if (isFsError(error, 'ENOENT')) missingIds.add(id)
					else throw error
				}
			}
			for (const entry of rebuilt.mainVisuals) await probe(entry)
			for (const item of rebuilt.characters)
				for (const entry of item.candidates) {
					if (entry.id === 'costume-epub') continue
					await probe(entry)
				}
			if (missingIds.size) {
				// 生成式候选的确定性路径按 id 含在 cachePath 里（造型候选
				// 同时含组身份）：文件缺失只证明这一个候选没画完。路径里
				// 没有 id 的候选（自定义主视觉路径，或测试桩的共享路径）
				// 无法按 id 判定，保留原样——它们要么从不生成，要么存在性
				// 检查已经放行了它们。
				const lost = (entry: Candidate) =>
					entry.cachePath.includes(entry.id) && missingIds.has(entry.id)
				rebuilt = {
					...rebuilt,
					mainVisuals: rebuilt.mainVisuals.filter((entry) => !lost(entry)),
					characters: rebuilt.characters.map((item) => ({
						...item,
						candidates: item.candidates.filter((entry) => !lost(entry)),
					})),
				}
			}
			// The illustration candidates the creator saw in the gate come
			// from the stored import list (verdicts may be absent when the
			// original run never reached screening — then there is nothing
			// imported to show either way).
			const importedView = imported
				? {
						fallback: imported.fallback,
						...(imported.error ? { error: imported.error } : {}),
						candidates: stored.map((entry) => {
							const verdict = imported.candidates.find(
								({ id }) => id === entry.id,
							)
							return {
								...entry,
								recommended: verdict?.recommended ?? false,
								characterId: verdict?.characterId,
							}
						}),
					}
				: undefined
			pool = rebuilt
			visual = await assembleVisual(
				rebuilt,
				bible,
				importedView,
				wizard.selectedIllustrations,
			)
			mergeImportedIntoPool(rebuilt, importedView)
		}

		async function prepareVisual(
			preparation: Preparation,
			signal: AbortSignal,
		) {
			detachPreparationConsumer?.()
			detachPreparationConsumer = preparation.attach(signal)
			if (!started) {
				const prerequisite = await racePreparationAbort(
					preparation.blocker(volumeId),
					signal,
				)
				if (prerequisite) {
					writePreparationState(project, workId, {
						status: 'blocked',
						blocked: {
							kind: 'earlier-volume',
							workId: prerequisite.workId,
							volumeId: prerequisite.volumeId,
							...(prerequisite.label ? { label: prerequisite.label } : {}),
						},
					})
					// The persisted state is honestly 'blocked' — nothing burned,
					// nothing failed. But a blocked run never starts a unit, so
					// its underway boundary would hang the explicit continue
					// forever: reject the boundary with the humanizable
					// prerequisite so the caller's alert names the earlier volume
					// to continue first. When another volume of the series did get
					// underway first the command already resolved, and this
					// rejection is a no-op — the snapshot/queue surface the block.
					// A blocked run never starts a unit, so its underway boundary
					// would hang the explicit continue forever. The parked state
					// is honest — nothing burned, nothing failed — so settle the
					// boundary as reached and let the command resolve: the caller
					// reads the blocker off the returned snapshot, and the queue
					// surfaces it with its deep link.
					resolveLaunchedUnderway?.()
					return
				}
				await racePreparationAbort(preparation.volume(volumeId), signal)
				summary = (await project.read(projectFiles.skeleton(volumeId))).overview
			}
			if (host.stages && !host.stages.includes('art')) {
				livePreparation()?.progress.skip('screening')
				livePreparation()?.progress.skip('candidates')
				if (!started) queue.start(workId, work.chapterIds)
				if (
					host.stages.some((stage) => stage === 'writing' || stage === 'review')
				)
					queue.confirmVisual(workId)
				return
			}
			const owner = await racePreparationAbort(visualOwner(project), signal)
			const approved = await racePreparationAbort(
				approvedVisual(project),
				signal,
			)
			if (!approved && owner !== workId) {
				const series = await project.read(projectFiles.series)
				const ownerVolumeId = series.volumeIds[0]
				const ownerWork = await project.read(
					projectFiles.work(ownerVolumeId, owner),
				)
				writePreparationState(project, workId, {
					status: 'blocked',
					blocked: {
						kind: 'visual-owner',
						workId: owner,
						volumeId: ownerVolumeId,
						label: ownerWork.title,
					},
				})
			}
			const inherited = await racePreparationAbort(
				admitVisual(host, project, workId),
				signal,
			)
			if (readPreparationState(project, workId)?.status === 'blocked')
				writePreparationState(project, workId, { status: 'running' })
			await refresh()
			const bible = (await productionBible(project, volumeId, workId)).art
			const wizard = await readImportWizard(project)
			const references = wizard.references.map((cachePath, i) => ({
				id: `reference-${i + 1}`,
				cachePath,
			}))
			if (inherited) {
				livePreparation()?.progress.skip('screening')
				livePreparation()?.progress.skip('candidates')
				if (!started) queue.start(workId, work.chapterIds)
				queue.confirmVisual(workId)
			} else if (
				references.length &&
				// 开关以即将确认时的作品设置为准（PRD-7）：上面 refresh 之后重读，
				// 创作者在准备期间改的开关在这里生效。
				!(await project.read(projectFiles.work(volumeId, workId))).settings
					.confirmWithReferences
			) {
				livePreparation()?.progress.skip('screening')
				livePreparation()?.progress.skip('candidates')
				await confirmSeriesVisual(
					bible.style,
					{
						mainVisuals: references.slice(0, 1),
						supplemental: references.slice(1),
						characters: [],
					},
					{
						mainVisualId: references[0].id,
						supplementalIds: references.slice(1).map(({ id }) => id),
						characters: [],
					},
				)
				if (!started) queue.start(workId, work.chapterIds)
				queue.confirmVisual(workId)
			} else {
				const screeningConcurrency = await host.config.resolveTextConcurrency()
				const live = livePreparation()
				live?.progress.begin('screening', 0)
				visualStage = 'screening'
				const imported = await withUsage(project, workId, 'draw', () =>
					screenImportedIllustrations(
						project,
						JSON.stringify(bible),
						() => host.config.resolveRoleModel('illustration-screening'),
						{
							replay: projectReplay,
							signal,
							concurrency: screeningConcurrency,
							onImageStart: (total) =>
								live?.progress.setTotal('screening', total),
							onImageDone: (failed) =>
								live?.progress.advance('screening', { failed }),
						},
						bible.characters
							.filter(
								({ major, firstSeenChapter }) =>
									major &&
									firstSeenChapter &&
									work.chapterIds.includes(firstSeenChapter),
							)
							.map(({ id }) => id),
					),
				)
				live?.progress.finish('screening')
				live?.progress.begin('candidates', 0)
				visualStage = 'candidates'
				const characterReferences = new Map<
					string,
					{ id: string; cachePath: string }
				>()
				for (const candidate of imported?.candidates ?? []) {
					const { characterId } = candidate
					if (characterId && !characterReferences.has(characterId))
						characterReferences.set(characterId, candidate)
				}
				pool = await art(signal).candidates(
					bible,
					work.chapterIds,
					undefined,
					imported
						? references.filter(
								({ cachePath }) =>
									!wizard.selectedIllustrations.some(
										(id) => cachePath === `source/references/${id}.png`,
									),
							)
						: references,
					characterReferences,
					{
						begin: (total) => live?.progress.begin('candidates', total),
						jobDone: (_id, failed) =>
							live?.progress.advance('candidates', { failed }),
					},
				)
				live?.progress.finish('candidates')
				visual = await assembleVisual(
					pool,
					bible,
					imported,
					wizard.selectedIllustrations,
				)
				mergeImportedIntoPool(pool, imported)
				await refresh()
				if (!started) queue.start(workId, work.chapterIds)
			}
		}
		function prepareInBackground(run: (signal: AbortSignal) => Promise<void>) {
			if (preparing) return undefined
			const controller = new AbortController()
			if (host.shutdown.signal.aborted) controller.abort()
			else
				host.shutdown.signal.addEventListener(
					'abort',
					() => controller.abort(),
					{
						once: true,
					},
				)
			preparationController = controller
			writePreparationState(project, workId, { status: 'running' })
			preparing = host
				.runJob(() => run(controller.signal))
				.then(
					() => {
						if (readPreparationState(project, workId)?.status === 'running')
							writePreparationState(project, workId, { status: 'done' })
						host.notify?.bibleChanged(workId, undefined, 'preparation')
					},
					(error: unknown) => {
						// Shutdown aborts preparation controllers as part of service
						// teardown, not because preparation itself failed. Leaving the
						// persisted row as running lets startup recovery present the
						// truthful stopped/crashed state instead of a misleading failure.
						if (host.shutdown.signal.aborted) return
						if (readPreparationState(project, workId)?.status === 'stopped')
							return
						const failure = creatorCommandError(error)
						const failedStage = preparationFailureStage()
						livePreparation()?.progress.failStage(failedStage)
						writePreparationState(project, workId, {
							status: 'failed',
							failedStage,
							error: failure,
						})
					},
				)
				.finally(() => {
					detachPreparationConsumer?.()
					detachPreparationConsumer = undefined
					preparing = undefined
					emit()
				})
			return preparing
		}
		function launchPreparation(resuming = false) {
			// Capture the exact run's underway boundary into the session-visible
			// deferred before the job even starts: continueProduction awaits it
			// immediately after launching, when `prepare()` has not yet resolved
			// the preparation — a livePreparation() read at that point would
			// race the asynchronous settings load and come back empty, letting
			// a start failure escape the command. The deferred is session-local
			// state, so a stop evicting the run never poisons the next launch.
			// The boundary races the run's own underway against an explicit
			// rejection: a blocked run never starts a unit, so its underway
			// would hang forever — the prepareVisual blocked branch rejects the
			// boundary with the prerequisite instead. Chaining the capture onto
			// the run promise would make that later rejection a no-op, hence
			// the race rather than a flat resolve.
			const boundary = Promise.withResolvers<void>()
			launchedUnderway = boundary.promise
			resolveLaunchedUnderway = () => boundary.resolve()
			// Consumers that never await the boundary (the gate-rebuild relaunch)
			// must not leave its rejection unhandled; the original failure already
			// surfaces through the persisted preparation state and `preparing`.
			boundary.promise.catch(() => {})
			return prepareInBackground(async (signal) => {
				// A run that dies before even resolving its preparation — settings
				// unreadable, the project corrupted — must not leave the start
				// command hanging on a boundary nobody settles; once the
				// preparation exists its own underway promise is the boundary.
				let preparation: Preparation
				try {
					preparation = await racePreparationAbort(prepare(resuming), signal)
					preparation.underway.then(
						() => boundary.resolve(),
						(error) => boundary.reject(error),
					)
				} catch (error) {
					boundary.reject(error)
					throw error
				}
				await prepareVisual(preparation, signal)
			})
		}
		/**
		 * The confirm-visual gate must survive an app restart: the in-memory
		 * pool is gone but every candidate file on disk is deterministic, so
		 * a parked gate repopulates at zero model cost — reassembled from the
		 * same file existence checks the batch itself uses. When the rebuild
		 * cannot account for every candidate file (a batch that died
		 * mid-paint), it rejects and the caller falls through to a real
		 * preparation rerun instead of presenting a broken gate.
		 */
		async function repopulateGate(signal: AbortSignal) {
			if (pool) return
			if (queue.snapshot(workId).phase !== 'confirm-visual') return
			if (await racePreparationAbort(approvedVisual(project), signal)) return
			if ((await racePreparationAbort(visualOwner(project), signal)) !== workId)
				return
			try {
				await rebuildPoolFromDisk(signal)
			} catch (error) {
				if (signal.aborted) throw error
				// Files genuinely missing: the zero-cost path cannot honestly
				// restore the gate. Drop the partial pool and let preparation
				// rerun — the journal keeps every surviving unit free.
				pool = undefined
				visual = null
				launchPreparation(true)
				return
			}
			emit()
		}
		host.checkOpen()
		admitted = true
		emit()
		host.chapterRecords.set(workId, records)
		host.settingsRefreshers.add(refresh)
		function continueProduction() {
			continuing ??= host
				.runJob(async () => {
					const controller = new AbortController()
					if (host.shutdown.signal.aborted) controller.abort()
					else
						host.shutdown.signal.addEventListener(
							'abort',
							() => controller.abort(),
							{ once: true },
						)
					// A restart parked at the confirm-visual gate repopulates the
					// pool before anything else is decided: confirm() must be able
					// to complete without repainting a single candidate.
					if (!preparing) await repopulateGate(controller.signal)
					if (preparing) return snapshot()
					const persisted = readPreparationState(project, workId)
					const chaptersExist = !!data
						.prepare('SELECT 1 FROM chapter WHERE work_id = ? LIMIT 1')
						.get(workId)
					const preparationIncomplete =
						persisted !== undefined && persisted.status !== 'done'
					const needsPreparation =
						!work.derivedFrom &&
						(!chaptersExist ||
							preparationIncomplete ||
							(!persisted && queue.snapshot(workId).phase === 'confirm-visual'))
					if (needsPreparation) {
						launchPreparation(
							pausedAfterCrash || persisted?.stopReason === 'crashed',
						)
						// The explicit-start boundary (D2/IPC-17): the command answers
						// once the preparation is genuinely underway — its first model
						// unit dispatched. A preparation that cannot start even one
						// unit (invalid model configuration, a missing prerequisite)
						// rejects here so the caller's alert carries the real error
						// instead of a success snapshot over a row flipping to
						// 准备失败. Everything underway reports later failures through
						// the persisted preparation state on the snapshot.
						const underway = launchedUnderway
						if (underway) {
							try {
								await racePreparationAbort(underway, controller.signal)
							} catch (error) {
								if (controller.signal.aborted) return snapshot()
								// Only a configuration error rejects the command: nothing
								// can run until the creator fixes the model setup, so the
								// alert must surface right at the continue/start control
								// rather than as a snapshot row the queue drawer cannot
								// show. Every other startup failure (corruption, transient
								// model errors) resolves here and surfaces honestly
								// through the persisted preparation state instead.
								const code =
									error instanceof Error && 'code' in error
										? error.code
										: (error as { code?: string } | undefined)?.code
								if (code !== 'invalid_config') return snapshot()
								throw error
							}
						}
						return snapshot()
					}
					await refresh()
					queue.continue(workId)
					return snapshot()
				})
				.finally(() => {
					continuing = undefined
				})
			return continuing
		}

		return {
			workId,
			project,
			queue,
			snapshot,
			records,
			confirm: (input: CommandInput<'production.confirmVisual'>) =>
				host.runJob(async () => {
					if (!pool && !preparing && snapshot().phase === 'confirm-visual') {
						// Direct confirm after a restart parked at the gate: rebuild
						// the pool at zero cost instead of dead-ending. When the files
						// cannot all be accounted for the rebuild launches a real
						// preparation rerun and the gate stays closed until it
						// finishes — the confirm then correctly rejects.
						const controller = new AbortController()
						if (host.shutdown.signal.aborted) controller.abort()
						await repopulateGate(controller.signal)
					}
					const choices = pool
					if (
						snapshot().phase !== 'confirm-visual' ||
						!choices ||
						confirmingVisual
					)
						return fail(
							'invalid_config',
							'当前没有可提交的主视觉确认，请刷新后重试',
						)
					confirmingVisual = true
					try {
						await refresh()
						if (
							(await approvedVisual(project)) ||
							(await visualOwner(project)) !== workId
						) {
							host.visualChanged(project.root)
							fail('invalid_config', '系列主视觉确认状态已变化，请刷新后重试')
						}
						const style = (await productionBible(project, volumeId, workId)).art
							.style
						await confirmSeriesVisual(style, choices, input)
						queue.confirmVisual(workId)
						host.visualChanged(project.root)
						return snapshot()
					} finally {
						confirmingVisual = false
					}
				}),
			start: () => continueProduction(),
			continue: () => continueProduction(),
			stop: () =>
				host.runJob(async () => {
					const persisted = readPreparationState(project, workId)
					// True only when a live run is actually interrupted: a preparation
					// already parked in blocked exited on its own (nothing is burning,
					// nothing is aborted), so claiming it stopped would lie in the toast.
					const preparationStopped =
						preparing !== undefined || persisted?.status === 'running'
					if (preparationStopped) {
						writePreparationState(project, workId, {
							status: 'stopped',
							stopReason: 'user',
						})
						preparationController?.abort()
						// Await the unwinding before returning: the abort settles the
						// in-flight model calls asynchronously, and a continue that
						// arrives while `preparing` is still set would no-op against
						// the dying run — the creator's 继续 must always restart. The
						// rejection is already accounted for in prepareInBackground's
						// own then-handler, so settling here only observes it.
						if (preparing) await preparing.catch(() => {})
					}
					const result = queue.stop(workId)
					// An in-flight candidate regeneration burns image calls on its
					// own per-command controller: stopping the work aborts it too —
					// honest stop means nothing keeps drawing after the answer.
					if (regenerating) {
						regenerating.controller.abort()
						await regenerating.done.catch(() => {})
					}
					if (preparationStopped) emit()
					return { ...result, preparationStopped }
				}),
			retry: (chapterId: string) =>
				host.runJob(async () => {
					await refresh()
					queue.retryChapter(workId, chapterId)
					return snapshot()
				}),
			redo: (chapterId: string, commitApproval?: CommitApproval) =>
				host.runJob(async () => {
					await refresh()
					queue.redoChapter(workId, chapterId, commitApproval)
					return snapshot()
				}),
			regenerateCandidates: (input: {
				characterId?: string
				costumeId?: string
				candidateId?: string
				mainVisual?: boolean
			}) =>
				host.runJob(async () => {
					// Guard: regeneration only makes sense while the confirm-visual
					// pool exists; the journal makes every still-valid candidate free.
					if (!pool || snapshot().phase !== 'confirm-visual')
						return fail('invalid_config', '当前没有可重出的候选，请刷新后重试')
					// One redraw at a time per work: a second click while the batch
					// is still painting rejects instead of double-billing.
					if (regenerating)
						return fail('invalid_config', '候选正在重出，请等这次完成')
					await refresh()
					const bible = (await productionBible(project, volumeId, workId)).art
					const currentPool = pool
					// 候选 id（costume-1 等）在每套造型之间重复，目标定位必须带
					// 组身份：主视觉按 id，造型候选必须同时匹配
					// characterId/costumeId + id——只有 candidateId 的调用绝不猜测
					// 第一个包含该 id 的造型。
					type Target = {
						scope: 'main' | { characterId: string; costumeId: string }
						id: string
						cachePath: string
					}
					const costumeScope = (item: {
						characterId: string
						costumeId: string
					}) => ({
						characterId: item.characterId,
						costumeId: item.costumeId,
					})
					const targets: Target[] = []
					if (input.candidateId) {
						const inMain = currentPool.mainVisuals.find(
							({ id }) => id === input.candidateId,
						)
						if (inMain && !input.characterId && !input.costumeId)
							targets.push({ scope: 'main', ...inMain })
						else {
							const scopedOwners = currentPool.characters.filter(
								(item) =>
									(!input.characterId ||
										item.characterId === input.characterId) &&
									(!input.costumeId || item.costumeId === input.costumeId),
							)
							const owner = scopedOwners.find((item) =>
								item.candidates.some(({ id }) => id === input.candidateId),
							)
							const found = owner?.candidates.find(
								({ id }) => id === input.candidateId,
							)
							if (!owner || !found)
								return fail(
									'invalid_config',
									'这张候选不在当前候选池里，请刷新后重试',
								)
							targets.push({ scope: costumeScope(owner), ...found })
						}
					} else if (input.mainVisual) {
						for (const entry of currentPool.mainVisuals)
							targets.push({ scope: 'main', ...entry })
					} else if (input.characterId || input.costumeId) {
						for (const item of currentPool.characters) {
							if (input.characterId && item.characterId !== input.characterId)
								continue
							if (input.costumeId && item.costumeId !== input.costumeId)
								continue
							for (const entry of item.candidates)
								targets.push({ scope: costumeScope(item), ...entry })
						}
						if (!targets.length)
							return fail(
								'invalid_config',
								'这套造型不在当前候选池里，请刷新后重试',
							)
					} else {
						return fail(
							'invalid_config',
							'重出候选需要指定一张候选、一套造型或主视觉',
						)
					}
					// 替换只针对批次自己生成的候选文件（candidates/ 区域）；
					// source/ 下的一切——创作者导入的参考图、EPUB 插图——绝不是
					// 候选批次的所有物，动它们就是损坏用户数据。costume-epub
					// 是 EPUB 插图的确定性编辑产物，文件保留、由存在性检查直接
					// 复用。重出采用先备份、后画、成功才弃旧：批次开始之前把旧
					// 文件复制到备份并移出路径（writeFile 原子 rename，新文件
					// 落盘即完成替换）；批次失败或中止时把备份原样放回——内存
					// 里的池在任何失败顺序下都引用磁盘上仍然存在的文件。
					// 未被针对的候选靠文件存在性检查跳过，零花费。
					const removals: { target: Target; backup: string }[] = []
					for (const target of targets) {
						if (target.id === 'costume-epub') continue
						if (!target.cachePath.startsWith('candidates/')) continue
						removals.push({
							target,
							backup: `${target.cachePath}.regen-backup`,
						})
					}
					const targetKey = (scope: Target['scope'], id: string) =>
						scope === 'main'
							? `main/${id}`
							: `${scope.characterId}/${scope.costumeId}/${id}`
					const targetIds = new Set(
						targets.map((target) => targetKey(target.scope, target.id)),
					)
					const isTarget = (
						group:
							| { kind: 'main'; index: number }
							| { kind: 'costume'; key: string },
						id: string,
					) =>
						targets.some((target) => {
							if (target.id !== id) return false
							if (group.kind === 'main') return target.scope === 'main'
							return (
								target.scope !== 'main' &&
								`${target.scope.characterId}/${target.scope.costumeId}` ===
									group.key
							)
						})
					const { wizard, references } = await wizardReferences()
					// 重出是创作端命令，不是服务后台任务：控制器挂在这次命令上，
					// production.stop 中止它；关机信号并联，服务关闭同样能打断。
					const controller = new AbortController()
					const signal = AbortSignal.any([
						controller.signal,
						host.shutdown.signal,
					])
					// 重画进度复用准备阶段的 candidates 计数器：确认页的准备进度
					// 面板按 done/total 展示重出进展，而不是几分钟没有任何反馈。
					const live = livePreparation()
					const restoreBackups = async () => {
						for (const { target, backup } of removals)
							try {
								const bytes = await project.readFile(backup)
								await project.writeFile(target.cachePath, bytes)
								await project.removeFile(backup).catch(() => {})
							} catch (error) {
								// A missing backup means this target never got swapped out
								// (nothing to restore); any other failure is a filesystem
								// problem the original batch error must not hide.
								if (!isFsError(error, 'ENOENT')) throw error
							}
					}
					const regenRun = (async () => {
						// Swap out the targets before anything paints: the batch only
						// repaints what is missing, so the existence check must see
						// the target gone from the start.
						for (const { target, backup } of removals)
							try {
								const bytes = await project.readFile(target.cachePath)
								await project.writeFile(backup, bytes)
								await project.removeFile(target.cachePath)
							} catch (error) {
								if (!isFsError(error, 'ENOENT')) throw error
							}
						try {
							const redrawn = await art(signal).candidates(
								bible,
								work.chapterIds,
								undefined,
								references,
								undefined,
								{
									begin: (total) => live?.progress.begin('candidates', total),
									jobDone: (_id, failed) =>
										live?.progress.advance('candidates', { failed }),
								},
								(job) => isTarget(job.group, job.id),
							)
							// The batch resolved: verify every swapped-out target really
							// produced a fresh file — a no-op redraw (nothing repainted,
							// nothing replaced) is a regeneration failure the creator
							// must see, not a silent success.
							const missing: string[] = []
							for (const { target } of removals) {
								try {
									await project.statFile(target.cachePath)
								} catch (error) {
									if (isFsError(error, 'ENOENT')) missing.push(target.cachePath)
									else throw error
								}
							}
							if (missing.length)
								throw new Error(
									`重出没有产生新文件（${missing.length} 项）：${missing[0]}`,
								)
							for (const { backup } of removals)
								await project.removeFile(backup).catch(() => {})
							return redrawn
						} catch (error) {
							await restoreBackups()
							throw error
						}
					})()
					const done = regenRun.then(
						() => undefined,
						() => undefined,
					)
					regenerating = { controller, done }
					let nextPool: VisualCandidates
					try {
						nextPool = await regenRun
					} catch (error) {
						// 批次失败：旧文件已按备份恢复（见上），内存里的池和快照
						// 视觉保持引用磁盘上仍然存在的文件——确认点绝不展示坏图，
						// 也不需要重建引用本来就有效的池。
						live?.progress.finish('candidates')
						emit()
						throw error
					} finally {
						regenerating = undefined
					}
					// 合并：重出的候选原位替换，其余候选（含创作者已选的）不动。
					const mergeCandidates = (
						scope: Target['scope'],
						before: { id: string; cachePath: string }[],
						after: { id: string; cachePath: string }[],
					) =>
						before.map((entry) => {
							if (!targetIds.has(targetKey(scope, entry.id))) return entry
							return after.find(({ id }) => id === entry.id) ?? entry
						})
					pool = {
						...nextPool,
						mainVisuals: mergeCandidates(
							'main',
							currentPool.mainVisuals,
							nextPool.mainVisuals,
						),
						supplemental: currentPool.supplemental,
						characters: currentPool.characters.map((item) => {
							const scope = costumeScope(item)
							const refreshed = nextPool.characters.find(
								(next) =>
									next.characterId === item.characterId &&
									next.costumeId === item.costumeId,
							)
							return refreshed
								? {
										...item,
										candidates: mergeCandidates(
											scope,
											item.candidates,
											refreshed.candidates,
										),
									}
								: item
						}),
					}
					live?.progress.finish('candidates')
					// 与 prepareVisual 相同的方式重建快照 visual；EPUB 插图的
					// 筛选结果不因重出改变——按导入报告里存储的原始插图文件
					// 重装（它们的 cachePath 指向 source/imports，绝不经过候选
					// 批次），推荐与否沿用现有快照里的筛选结论。
					const report = (await project.read(
						projectFiles.importReport,
					)) as WizardReport
					const storedIllustrations = report.illustrations ?? []
					const previousImported = visual?.importedIllustrations
					visual = await assembleVisual(
						pool,
						bible,
						previousImported
							? {
									fallback: previousImported.fallback,
									...(previousImported.error
										? { error: previousImported.error }
										: {}),
									candidates: storedIllustrations.map((entry) => ({
										id: entry.id,
										cachePath: entry.cachePath,
										recommended: previousImported.recommended.includes(
											entry.id,
										),
										characterId: undefined,
									})),
								}
							: undefined,
						wizard.selectedIllustrations,
					)
					emit()
					return snapshot()
				}),
			pickAssetCandidate: (assetId: string, candidateId: string) =>
				host.runJob(async () => {
					await refresh()
					await queue.pickAssetCandidate(workId, assetId, candidateId)
					return snapshot()
				}),
			rewriteScene,
			redraw,
			adoptImage,
			imageConcurrency,
			async asset(id: string) {
				const asset = (await service.registry()).entries.find(
					(entry) =>
						entry.id === id &&
						(entry.status === 'drawn' || entry.status === 'placeholder'),
				)
				return asset
					? { cachePath: await cache(host, project, asset.path) }
					: null
			},
		}
	} catch (error) {
		// Cleanup path: the session-open failure itself propagates via the
		// rethrow below; this only tears down the half-assembled session so a
		// retry does not inherit a live scheduler or a closed project.
		if (scheduler) {
			scheduler.dispose()
			await scheduler.idle()
			host.schedulers.delete(scheduler)
		}
		host.workQueue.detach(workId)
		project.close()
		host.checkOpen()
		throw error
	}
}

export async function get(host: ProductionHost, workId: string) {
	await host.ready()
	host.checkOpen()
	const session = host.sessions.get(workId)
	if (session) return session
	// 打开会话本身不计入制作忙碌：打开只读工程状态、恢复中断的现场，
	// 真正的制作活动（整卷准备、章节调度）分别由 preparation 的 loading
	// 计数和 workQueue.busy 覆盖——若把只读打开也算忙碌，打开作品页/
	// 编辑器后立刻退出会弹出假的「制作仍在进行」确认（且 awaitingVisual
	// 的豁免本就只是抵消这里的计数，两边同减后语义不变）。
	const result = open(host, workId).catch((error) => {
		// Cleanup path: the open failure itself propagates via the rethrow
		// below; this only evicts the rejected session so a retry re-opens.
		host.sessions.delete(workId)
		throw error
	})
	host.sessions.set(workId, result)
	return result
}
