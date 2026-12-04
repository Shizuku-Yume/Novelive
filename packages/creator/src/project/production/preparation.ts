import { projectFiles } from '@novelive/format/model'
import { createReplayFetch } from '../../replay'
import { prepareSeries } from '../../synthesis/incremental'
import { existing } from '../../synthesis/patch'
import { Project } from '../index'
import { remember } from './bindings'
import { crashPaused, fail } from './fail'
import { createPreparationProgress } from './progress'
import type { Preparation, ProductionHost } from './types'

export type PreparationModels = {
	organizer: Parameters<typeof prepareSeries>[1]['previewConnection']
	director: Parameters<typeof prepareSeries>[1]['synthesisConnection']
}
type BlockedPrerequisite = {
	workId: string
	volumeId: string
	label?: string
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
			language,
			fetch: createReplayFetch(host.productionReplay(project)),
			signal: controller.signal,
			concurrency: await host.config.resolveTextConcurrency(),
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
