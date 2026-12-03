import { projectFiles, type Style } from '@novelive/format/model'
import { existing } from '../../synthesis/patch'
import type { Project } from '../index'
import { remember } from './bindings'
import type { ProductionHost } from './types'

/**
 * Series visual admission: the first work of a series produces the visual
 * candidates; every other work waits until a confirmed style exists (or
 * inherits it directly).
 */
export async function visualOwner(project: Project) {
	const series = await project.read(projectFiles.series)
	return (await project.read(projectFiles.volume(series.volumeIds[0])))
		.workIds[0]
}

export async function approvedVisual(
	project: Project,
): Promise<Style | undefined> {
	const document = await existing(() =>
		project.read(projectFiles.style({ level: 'series' })),
	)
	return document?.entries.find(
		(style) => style.status === 'confirmed' && style.references?.length,
	)
}

export async function admitVisual(
	host: ProductionHost,
	project: Project,
	workId: string,
) {
	for (;;) {
		host.checkOpen()
		let change = host.visualChanges.get(project.root)
		if (!change) {
			change = Promise.withResolvers<void>()
			host.visualChanges.set(project.root, change)
		}
		const approved = await approvedVisual(project)
		host.checkOpen()
		if (approved) {
			host.visualChanged(project.root)
			return approved
		}
		const owner = await visualOwner(project)
		if (owner === workId) return undefined
		const series = await project.read(projectFiles.series)
		const ownerTitle = (
			await project.read(projectFiles.work(series.volumeIds[0], owner))
		).title
		await remember(host, owner, project.root, ownerTitle)
		host.checkOpen()
		host.awaitingVisual++
		host.publishBusy()
		try {
			await Promise.race([
				change.promise,
				host.get(owner).then(() => change.promise),
			])
		} finally {
			host.awaitingVisual--
			host.publishBusy()
		}
	}
}
