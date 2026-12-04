import { createHash } from 'node:crypto'
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { dirname, extname, join } from 'node:path'
import { projectFiles } from '@novelive/format/model'
import { existing } from '../../synthesis/patch'
import { formatBinding, parseBinding } from '../binding'
import type { Project } from '../index'
import { fail } from './fail'
import type { ProductionHost } from './types'

/**
 * Work-id ↔ project-directory binding persistence, work identity resolution
 * and the content-addressed cache copies the player and the attention panel
 * read.
 */
export async function remember(
	host: ProductionHost,
	workId: string,
	directory: string,
	title?: string,
) {
	const file = join(host.bindingsDir, workId)
	await mkdir(dirname(file), { recursive: true })
	const tmp = join(
		host.dataDir,
		`.binding-${workId}-${Math.random().toString(36).slice(2)}.tmp`,
	)
	// 第二行的作品名给书库的 unreadable 行当标题用（绑定指向的文件夹
	// 读不到时，创作者仍能认出这是哪部作品）；老绑定只有目录一行。
	await writeFile(tmp, formatBinding(directory, title))
	await rename(tmp, file)
}

export async function forget(host: ProductionHost, workId: string) {
	await rm(join(host.bindingsDir, workId), { force: true })
}

export async function directory(host: ProductionHost, workId: string) {
	const binding = await existing(() =>
		readFile(join(host.bindingsDir, workId), 'utf8'),
	)
	return (
		(binding ? parseBinding(binding).directory : undefined) ??
		fail('not_found', '工程中找不到这部作品')
	)
}

export async function identity(
	project: Project,
	workId: string,
): Promise<{ seriesId: string; volumeId: string; workId: string }> {
	const series = await project.read(projectFiles.series)
	const volumes = await Promise.all(
		series.volumeIds.map((id) => project.read(projectFiles.volume(id))),
	)
	const volume =
		volumes.find(({ workIds }) => workIds.includes(workId)) ??
		fail('not_found', '工程中找不到这部作品')
	return { seriesId: series.seriesId, volumeId: volume.volumeId, workId }
}

export async function readBinding(host: ProductionHost, workId: string) {
	const binding = await existing(() =>
		readFile(join(host.bindingsDir, workId), 'utf8'),
	)
	return binding === undefined ? undefined : parseBinding(binding).directory
}

export async function cache(
	host: Pick<ProductionHost, 'cacheDir'>,
	project: Project,
	path: string,
) {
	const bytes = await project.readFile(path)
	const file = `production/${createHash('sha256').update(bytes).digest('hex')}${extname(path)}`
	const destination = join(host.cacheDir, file)
	try {
		// Content-addressed: an existing destination is byte-identical, so the
		// copy is already done — re-reading callers (the run-history
		// projection among them) must not rewrite it on every view.
		await readFile(destination)
		return file
	} catch {
		await mkdir(dirname(destination), { recursive: true })
		await writeFile(destination, bytes)
		return file
	}
}
