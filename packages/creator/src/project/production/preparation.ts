import { projectFiles } from '@novelive/format/model'
import { InvalidConfigError } from '../../config/preflight'
import { withResourceLock } from '../../editor/history/storage'
import { cropRoster, cropSelectedIllustrations } from '../../import/wizard'
import { readIllustrationCropIndex } from '../../import/wizard/illustration-crops'
import { createReplayFetch } from '../../replay'
import { prepareSeries } from '../../synthesis/incremental'
import { existing, readCommittedBible } from '../../synthesis/patch'
import { withUsage } from '../../usage'
import { SpendBudgetError } from '../../usage/spend'
import { Project } from '../index'
import { remember } from './bindings'
import { crashPaused, fail } from './fail'
import { createPreparationProgress } from './progress'
import type { Preparation, ProductionHost } from './types'

export type PreparationModels = {
	organizer: Parameters<typeof prepareSeries>[1]['previewConnection']
	director: Parameters<typeof prepareSeries>[1]['synthesisConnection']
	// NOTE: the vision-validated `illustration-screening` connection that
	// crop-bearing entity cards run on is deliberately absent here.
	// `productionModels` must not resolve it eagerly — the visual slot is
	// legitimately text-only for creators who never import illustrations,
	// so eager resolution would block even writing-only runs. Preparation
	// resolves it once, tolerating the vision-required rejection exactly
	// like the crop pass itself does (degrade, never fail the production).
}
type BlockedPrerequisite = {
	workId: string
	volumeId: string
	label?: string
}

/**
 * Resolve the vision-validated `illustration-screening` role connection for
 * crop-bearing entity cards, tolerating exactly one failure shape: the
 * structured vision-required rejection (`vision_unsupported`) that fires
 * when the configured visual slot is text-only or unassigned — a legitimate
 * configuration for creators who never import illustrations. Every other
 * resolution error propagates.
 */
export async function resolveScreeningTolerant(
	host: ProductionHost,
): Promise<Parameters<typeof prepareSeries>[1]['visionConnection']> {
	try {
		return await host.config.resolveRoleModel('illustration-screening')
	} catch (error) {
		if (
			error instanceof InvalidConfigError &&
			error.code === 'vision_unsupported'
		)
			return undefined
		throw error
	}
}

/**
 * Change-detection digest of the persisted crop index: the per-character
 * crop paths and per-illustration colour flags are exactly what downstream
 * consumers (entity-card crop inputs, style/mono lanes) observe, so two
 * indexes with the same digest are interchangeable and the re-synthesis
 * must not fire for them.
 */
function cropIndexDigest(
	index: Awaited<ReturnType<typeof cropSelectedIllustrations>>,
): string | undefined {
	if (!index) return undefined
	return JSON.stringify({
		characters: index.characters.map((entry) => [
			entry.characterId,
			entry.bodyCropPath,
			entry.faceCropPath,
		]),
		colorModes: index.illustrations.map((entry) => [entry.id, entry.colorMode]),
	})
}

/**
 * Per-volume preparation: chapter previews and volume synthesis run in the
 * background ahead of chapter production. Each volume exposes a gate promise
 * the production session awaits before starting the volume's first chapter.
 */
export function startPreparation(
	host: ProductionHost,
	root: string,
	language: string,
	models: PreparationModels,
	resumingVolume?: string,
	/**
	 * Fired when one volume's synthesis publication committed during
	 * preparation — the invalidation channel that lets open bible pages drop
	 * their preparing state per volume instead of waiting for the end.
	 */
	onVolumeReady?: (volumeId: string) => void,
): Preparation {
	const progress = createPreparationProgress()
	const controller = new AbortController()
	const initialized = Promise.withResolvers<void>()
	// Preparation is "underway" once its first unit actually runs — a chapter
	// preview enters the lane or settles, a synthesis step begins or a
	// synthesis unit settles. Journal-reused units count exactly like fresh
	// ones (IPC-17/D2 liveness): a stop+restart whose preparation is entirely
	// journaled never fires a *start* callback — the reused preview settles
	// without one, the fingerprint-matched volume never synthesizes at all —
	// but every reused unit still fires its settle callback, so the boundary
	// must resolve there too, or the explicit continue would wait forever
	// on a preparation that is already finishing. The explicit-start commands
	// (production.start/continue) await exactly this boundary: a run that
	// cannot dispatch even one unit — invalid model configuration, a missing
	// prerequisite — rejects the command instead of answering a success
	// snapshot while the row flips to 准备失败; a run genuinely underway
	// resolves the command and reports its later failures through the
	// persisted preparation state.
	const underway = Promise.withResolvers<void>()
	const noteUnderway = () => {
		underway.resolve()
	}
	// Preparation failure is stored in `failure` and re-thrown to waiters at
	// their own await points; the gate and initialized promises themselves only
	// ever resolve, so no rejection can die unhandled.
	const volumes = new Map<
		string,
		ReturnType<typeof Promise.withResolvers<void>>
	>()
	const blocked = new Map<string, BlockedPrerequisite>()
	const consumers = new Set<AbortSignal>()
	// Volume id → its works, captured while scanning the series: synthesis
	// publications are series-wide state, but invalidation is work-scoped, so
	// the notify hook fans out one event per work of the published volume.
	const volumeWorks = new Map<string, string[]>()
	host.loading++
	host.publishBusy()
	let failure: unknown
	const running = (async () => {
		using project = await Project.open(root)
		const series = await project.read(projectFiles.series)
		let missingDigest: BlockedPrerequisite | undefined
		for (const volumeId of series.volumeIds) {
			const volume = await project.read(projectFiles.volume(volumeId))
			volumeWorks.set(volumeId, [...volume.workIds])
			for (const workId of volume.workIds) {
				const work = await project.read(projectFiles.work(volumeId, workId))
				if (
					!project.database
						.prepare('SELECT 1 FROM work WHERE work_id = ?')
						.get(workId)
				)
					project.tasks.registerWork({ workId, title: work.title })
			}
			if (missingDigest !== undefined) {
				blocked.set(volumeId, missingDigest)
				continue
			}
			const crashedWorkId = volume.workIds.find((id) =>
				crashPaused(project, id),
			)
			const paused = volumeId !== resumingVolume && crashedWorkId !== undefined
			if (paused) {
				const digest = await existing(() =>
					project.read(projectFiles.digest(volumeId)),
				)
				if (!digest)
					missingDigest = {
						workId: crashedWorkId ?? volume.workIds[0],
						volumeId,
						label: volume.title,
					}
				continue
			}
			const gate = Promise.withResolvers<void>()
			volumes.set(volumeId, gate)
		}
		initialized.resolve()
		await prepareSeries(project, {
			previewConnection: models.organizer,
			synthesisConnection: models.director,
			// The vision-validated `illustration-screening` connection crop-bearing
			// entity cards run on — the same role the crop pass itself resolves.
			// Resolution is tolerated exactly like the crop pass's own failure
			// handling: a vision-incapable (or missing) visual slot must not fail a
			// production that never imports illustrations, so only the structured
			// vision-required rejection degrades to `undefined` — crop-bearing
			// units then surface per-entity typed failures instead of silently
			// dropping their images, and only when crops actually exist. Any other
			// resolution error (corrupt assignments, missing provider) still
			// propagates as the configuration failure it is.
			visionConnection: await resolveScreeningTolerant(host),
			language,
			fetch: createReplayFetch(host.productionReplay(project)),
			signal: controller.signal,
			concurrency: await host.config.resolveTextConcurrency(),
			cropPass: {
				run: async (cropVolumeId) => {
					// The crop pass runs inside preparation, right after the volume's
					// first synthesis commits its roster — the one moment both sides
					// of the dependency exist: the bible names the characters, and the
					// re-synthesis machinery is still inside the same preparation run,
					// so the crop-bearing cards land before the volume's gate resolves
					// and before any costume candidate draws. Failure degrades exactly
					// like in the visual lane: no illustration references, preparation
					// continues — while cancellation and spend-budget refusals
					// propagate as hard stops.
					const bible = await readCommittedBible(project)
					const volume = await project.read(projectFiles.volume(cropVolumeId))
					const workId = volume.workIds[0]
					const cropWork = workId
						? await project.read(projectFiles.work(cropVolumeId, workId))
						: undefined
					const screenable = bible.character.filter(
						({ major, firstSeenChapter }) =>
							major &&
							firstSeenChapter &&
							(cropWork?.chapterIds.includes(firstSeenChapter) ?? false),
					)
					// The digest comparison must bracket exactly one crop pass, so
					// the pass itself runs under the project-wide resource lock the
					// visual lane's invocation shares: a stop/restart overlapping
					// this pass can never box the same illustration twice, and the
					// before/after digests never observe a sibling's half-written
					// index.
					const digests = await withResourceLock(
						project,
						'illustration-crops',
						async () => {
							const prior = cropIndexDigest(
								await readIllustrationCropIndex(project),
							)
							try {
								await withUsage(project, workId ?? cropVolumeId, 'draw', () =>
									cropSelectedIllustrations(
										project,
										JSON.stringify(bible),
										cropRoster(screenable),
										() =>
											host.config.resolveRoleModel('illustration-screening'),
										{
											replay: host.productionReplay(project),
											signal: controller.signal,
										},
										screenable.map(({ id }) => id),
									),
								)
							} catch (error) {
								if (error instanceof SpendBudgetError) throw error
								controller.signal.throwIfAborted()
								console.error('插图人物裁切失败', error)
								return { prior, after: prior }
							}
							return {
								prior,
								after: cropIndexDigest(
									await readIllustrationCropIndex(project),
								),
							}
						},
					)
					return digests.prior !== digests.after
				},
			},
			notifyPublication: (publishedVolume) => {
				for (const workId of volumeWorks.get(publishedVolume) ?? [])
					host.notify?.bibleChanged(workId, publishedVolume, 'synthesis')
			},
			preparationProgress: {
				previewBegin: (total) => progress.begin('preview', total),
				previewChapterStart: (label) => {
					noteUnderway()
					progress.current('preview', label)
				},
				previewChapterDone: () => {
					// Reused journal units settle without a start callback — the
					// settle itself proves preparation is genuinely progressing.
					noteUnderway()
					progress.advance('preview')
				},
				previewFinish: () => progress.finish('preview'),
				synthesisBegin: () => progress.begin('synthesis', 0),
				// The stage only turns running when its first unit or step lands:
				// synthesis is strictly sequential after the previews, and marking
				// it running at series start would show two spinning stages (and
				// inflate its elapsed time and spend window) while nothing
				// synthesis-shaped has started yet.
				synthesisUnit: (failed) => {
					// Same liveness contract as the preview settle: a reused
					// synthesis unit never fired a step start for itself.
					noteUnderway()
					progress.begin('synthesis', 0)
					progress.advance('synthesis', { failed })
				},
				synthesisStep: (step) => {
					noteUnderway()
					progress.begin('synthesis', 0)
					progress.current('synthesis', step)
				},
				synthesisFinish: () => progress.finish('synthesis'),
			},
			skipVolume: async (volumeId) => {
				if (!volumes.has(volumeId)) return true
				const volume = await project.read(projectFiles.volume(volumeId))
				const started = volume.workIds.every((id) =>
					project.database
						.prepare('SELECT 1 FROM chapter WHERE work_id = ? LIMIT 1')
						.get(id),
				)
				if (started) volumes.get(volumeId)?.resolve()
				return started
			},
			onReady: async (volumeId) => {
				volumes.get(volumeId)?.resolve()
				onVolumeReady?.(volumeId)
				const volume = await project.read(projectFiles.volume(volumeId))
				for (const id of volume.workIds) {
					const work = await project.read(projectFiles.work(volumeId, id))
					await remember(host, id, root, work.title)
					if (!host.shutdown.signal.aborted && !crashPaused(project, id))
						// The pre-warmed session surfaces its own failure when the work
						// is selected (the rejection stays on the cached session promise);
						// this handler only logs it so the pre-warm cannot die silently.
						void host.get(id).catch((error: unknown) => {
							console.error(`Pre-warming session for ${id} failed`, error)
						})
				}
			},
		})
		// A run that completed without dispatching even one unit — every
		// volume skipped or empty — is still genuinely finished, so the
		// underway boundary resolves at completion: the explicit continue
		// must never hang on a preparation that no longer exists. A run
		// that did dispatch units already resolved; this is a no-op then.
		noteUnderway()
	})()
		.catch((error) => {
			// The failure reaches every waiter through `failure` checked at their
			// own await points in has()/volume(), and `running` is consumed in
			// prepare() and during service close; this handler only evicts the
			// dead preparation so a retry starts fresh.
			failure = error
			host.preparations.delete(root)
			initialized.resolve()
			// A run that died before its first unit never got underway: the
			// explicit-start command awaiting this boundary must see the failure,
			// not hang or resolve into a preparation that no longer exists.
			underway.reject(error)
			for (const gate of volumes.values()) gate.resolve()
			throw error
		})
		.finally(() => {
			host.loading--
			host.publishBusy()
		})
	// close() only sees preparations still in the map, and prepare() consumes
	// `running` only while iterating — a failed preparation nobody is awaiting
	// must not die as an unhandled rejection, so the failure is logged here.
	// Aborts are control flow (creator stop or service shutdown), not a
	// preparation failure worth alarming about.
	running.catch((error: unknown) => {
		if (!controller.signal.aborted && !host.shutdown.signal.aborted)
			console.error('Volume preparation failed', error)
	})
	// The underway promise rejects when the run dies before its first unit;
	// sessions awaiting it consume the rejection, but a preparation nobody
	// started explicitly (a series neighbor's pre-warm) must not die as an
	// unhandled rejection — the original failure already reaches every waiter
	// through `running`/`failure` and is logged above.
	underway.promise.catch(() => {})
	return {
		controller,
		running,
		progress,
		underway: underway.promise,
		attach(signal: AbortSignal) {
			if (signal.aborted) {
				if (!consumers.size) controller.abort()
				return () => {}
			}
			consumers.add(signal)
			const abort = () => {
				consumers.delete(signal)
				if (!consumers.size) controller.abort()
			}
			signal.addEventListener('abort', abort, { once: true })
			return () => {
				consumers.delete(signal)
				signal.removeEventListener('abort', abort)
			}
		},
		async has(volumeId: string) {
			await initialized.promise
			if (failure !== undefined) throw failure
			// A run whose controller died (every consumer stopped, or the service
			// shut it down) cannot finish any volume: report it absent so the
			// next starter evicts the corpse and launches a fresh shared run
			// instead of awaiting gates that will never open.
			if (controller.signal.aborted) return false
			return volumes.has(volumeId)
		},
		async volume(volumeId: string) {
			await initialized.promise
			if (failure !== undefined) throw failure
			const prerequisite = blocked.get(volumeId)
			if (prerequisite !== undefined)
				fail(
					'invalid_config',
					`请先继续制作前卷：${prerequisite.label ?? prerequisite.volumeId}`,
				)
			await volumes.get(volumeId)?.promise
			if (failure !== undefined) throw failure
		},
		async blocker(volumeId: string) {
			await initialized.promise
			return blocked.get(volumeId)
		},
	}
}
