import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { projectFiles } from '@novelive/format/model'
import sharp from 'sharp'
import { CreativeRevisions } from '../../../../packages/creator/src/editor/revisions'
import { ProjectEditor } from '../../../../packages/creator/src/editor/revisions/editor'
import { importTxtProject } from '../../../../packages/creator/src/import/bootstrap'
import { Project } from '../../../../packages/creator/src/project'
import type { ReplayOptions } from '../../../../packages/creator/src/replay'

const original = [
	'第一章 纸船',
	'暮色中，一只纸船从桥下漂过。',
	'第二章 灯火',
	'桥边的灯亮了，纸船继续向前漂。',
	'',
].join('\n')

export const directory = import.meta.dirname
export const volumeId = 'v0001'
export const chapterId = 'ch0001'
export const sceneId = 'aabbccdd'
export const assetId = 'ada/uniform/neutral'
export const scene = [
	'scene 纸船',
	'source p0001-p0001',
	'',
	`@show ${assetId} center`,
	': 暮色中，一只纸船从桥下漂过。 #0001',
	': 桥下很安静。 #0002',
	'',
].join('\n')
export const rewritten = [
	'scene 纸船',
	'source p0001-p0001',
	'',
	'@show ada/uniform/neutral center',
	': 暮色里，一只纸船从桥下慢慢漂过。',
	': 桥下很安静。',
	': 远处传来笛声。',
].join('\n')
export const instruction = '让结尾多一点声音'
export const rule = '纸船始终是白色的'

/** Imports the gate novel, publishes one scene and one drawn base marked stale. */
export async function revisionProject(folder: string, _replay: ReplayOptions) {
	const sourcePath = join(folder, 'paper-boat.txt')
	await writeFile(sourcePath, original)
	const imported = await importTxtProject({
		sourcePath,
		folder,
		title: 'Paper boat',
		encoding: 'utf-8',
	})
	if (imported.status !== 'ready') throw new Error('Fixture import failed')
	const { projectDir, workId } = imported
	const project = await Project.open(projectDir)
	const ref = { volumeId, workId, chapterId }
	const chapter = await project.read(projectFiles.chapter(ref))
	await project.write(projectFiles.chapter(ref), {
		...chapter,
		sceneIds: [sceneId],
	})
	await project.writeFile(projectFiles.scene(ref, sceneId), scene)
	const path = `assets/characters/${assetId}.webp`
	const png = await sharp({
		create: {
			width: 64,
			height: 96,
			channels: 4,
			background: { r: 32, g: 48, b: 96, alpha: 1 },
		},
	})
		.png()
		.toBuffer()
	await project.writeFile(path, png)
	const depicts = { characters: ['ada'] }
	await project.write(projectFiles.assetRegistry({ level: 'series' }), {
		formatVersion: 1,
		entries: [
			{
				id: assetId,
				path,
				type: 'character',
				status: 'drawn',
				aliases: [],
				depicts,
			},
		],
	})
	project.registerWork({ workId, title: 'Paper boat' })
	project.database
		.prepare(
			"INSERT INTO asset (work_id, asset_id, kind, scope_level, scope_id, file_path, status, revision, depicts_json, metadata_json, created_at, updated_at) VALUES (?, ?, 'character', 'series', 'series', ?, 'stale', 1, ?, ?, 0, 0)",
		)
		.run(
			workId,
			assetId,
			path,
			JSON.stringify(depicts),
			JSON.stringify({ characterId: 'ada' }),
		)
	const redone: string[] = []
	const editor = new ProjectEditor(project, volumeId, workId)
	const revisions = new CreativeRevisions(project, workId, editor, {
		rewriteScene: async () => {
			throw new Error('rewriteScene stub not overridden')
		},
		redraw: async (_asset, target) => target.save(await project.readFile(path)),
		redo: async (id) => redone.push(id),
		imageConcurrency: async () => 1,
	})
	return { project, workId, ref, editor, revisions, redone, path }
}
