import { projectFiles } from '@novelive/format/model'
import { createReplayFetch } from '../../replay'
import { prepareSeries } from '../../synthesis/incremental'
import { existing } from '../../synthesis/patch'
import { Project } from '../index'
import { remember } from './bindings'
import { crashPaused, fail, type ProductionHost } from './host'

/**
 * Per-volume preview/synthesis preparation gate (created by startPreparation).
 */
export interface Preparation {
	readonly controller: AbortController
	readonly running: Promise<void>
	has(volumeId: string): Promise<boolean>
	volume(volumeId: string): Promise<void>
}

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
): Preparation {
	const controller = new AbortController()
	const initialized = Promise.withResolvers<void>()
	void initialized.promise.catch(() => {})
	const volumes = new Map<
		string,
		ReturnType<typeof Promise.withResolvers<void>>
	>()
	const blocked = new Map<string, string>()
	host.loading++
	host.publishBusy()
	const running = (async () => {
		using project = await Project.open(root)
		const series = await project.read(projectFiles.series)
		let missingDigest: string | undefined
		for (const volumeId of series.volumeIds) {
			const volume = await project.read(projectFiles.volume(volumeId))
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
			void gate.promise.catch(() => {})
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
				const volume = await project.read(projectFiles.volume(volumeId))
				for (const id of volume.workIds) {
					await remember(host, id, root)
					if (!host.shutdown.signal.aborted && !crashPaused(project, id))
						void host.get(id).catch(() => {})
				}
			},
		})
	})()
		.catch((error) => {
			host.preparations.delete(root)
			initialized.reject(error)
			for (const gate of volumes.values()) gate.reject(error)
			throw error
		})
		.finally(() => {
			host.loading--
			host.publishBusy()
		})
	void running.catch(() => {})
	return {
		controller,
		running,
		async has(volumeId: string) {
			await initialized.promise
			return volumes.has(volumeId)
		},
		async volume(volumeId: string) {
			await initialized.promise
			const prerequisite = blocked.get(volumeId)
			if (prerequisite !== undefined)
				fail('invalid_config', `请先继续制作前卷：${prerequisite}`)
			await volumes.get(volumeId)?.promise
		},
	}
}
