import { stat } from 'node:fs/promises'
import { join } from 'node:path'
import {
	defaultWorkSettings,
	formatVersion,
	projectFiles,
} from '@novelive/format/model'
import { DomainProject } from '../../domain/project'
import { sampleDirectory, sampleWorkId as workId } from '../../domain/usage'
import { isFsError } from '../../fs-error'

// Kept outside library bindings, but included in the same request ledger.
export async function sampleProject(dataDir: string) {
	const root = join(dataDir, sampleDirectory)
	try {
		await stat(root)
		return root
	} catch (error) {
		if (!isFsError(error, 'ENOENT')) throw error
	}
	const volumeId = 'sample'
	const chapterId = 'sample'
	const title = '编剧试写'
	const project = await DomainProject.create(root, {
		seriesId: 'samples',
		formatVersion,
		title,
		volumeIds: [volumeId],
	})
	try {
		await project.write(projectFiles.volume(volumeId), {
			volumeId,
			formatVersion,
			title,
			workIds: [workId],
		})
		await project.write(projectFiles.work(volumeId, workId), {
			formatVersion,
			workId,
			title,
			chapterIds: [chapterId],
			version: 0,
			minReaderVersion: 1,
			appVersion: '0.1.0',
			language: 'zh-CN',
			settings: defaultWorkSettings(),
		})
		project.store.upsertWork({ workId, volumeId, title })
		project.store.upsertChapter({ workId, volumeId, chapterId, title, seq: 1 })
		return root
	} finally {
		project.close()
	}
}
