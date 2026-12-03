import { projectFiles } from '@novelive/format/model'
import { createReplayFetch } from '../../replay'
import { prepareSeries } from '../../synthesis/incremental'
import { existing } from '../../synthesis/patch'
import { Project } from '../index'
import { remember } from './bindings'
import { crashPaused, fail } from './fail'
import type { Preparation, ProductionHost } from './types'

export type PreparationModels = {
	organizer: Parameters<typeof prepareSeries>[1]['previewConnection']
	director: Parameters<typeof prepareSeries>[1]['synthesisConnection']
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
	const controller = new AbortController()
	const initialized = Promise.withResolvers<void>()
	// Preparation failure is stored in `failure` and re-thrown to waiters at
	// their own await points; the gate and initialized promises themselves only
	// ever resolve, so no rejection can die unhandled.
	const volumes = new Map<
		string,
		ReturnType<typeof Promise.withResolvers<void>>
	>()
	const blocked = new Map<string, string>()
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
		let missingDigest: string | undefined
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
			const paused =
				volumeId !== resumingVolume &&
				volume.workIds.some((id) => crashPaused(project, id))
			if (paused) {
				const digest = await existing(() =>
					project.read(projectFiles.digest(volumeId)),
				)
				if (!digest) missingDigest = volume.title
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
					await remember(host, id, root)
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
	})()
		.catch((error) => {
			// The failure reaches every waiter through `failure` checked at their
			// own await points in has()/volume(), and `running` is consumed in
			// prepare() and during service close; this handler only evicts the
			// dead preparation so a retry starts fresh.
			failure = error
			host.preparations.delete(root)
			initialized.resolve()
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
	running.catch((error: unknown) => {
		console.error('Volume preparation failed', error)
	})
	return {
		controller,
		running,
		async has(volumeId: string) {
			await initialized.promise
			if (failure !== undefined) throw failure
			return volumes.has(volumeId)
		},
		async volume(volumeId: string) {
			await initialized.promise
			if (failure !== undefined) throw failure
			const prerequisite = blocked.get(volumeId)
			if (prerequisite !== undefined)
				fail('invalid_config', `请先继续制作前卷：${prerequisite}`)
			await volumes.get(volumeId)?.promise
			if (failure !== undefined) throw failure
		},
	}
}
