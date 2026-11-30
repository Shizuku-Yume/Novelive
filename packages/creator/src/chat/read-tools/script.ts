import type { AgentTool } from '@earendil-works/pi-agent-core'
import { obj, opt, str } from '@earendil-works/pi-schema'
import { projectFiles } from '@novelive/format/model'
import type { CompiledScene } from '../../../../format/src/script/compile'
import { compileEditorScript } from '../../../../format/src/script/editing'
import { evidencePage } from '../evidence-page'
import type { ReadToolsOptions } from './options'
import { inline, notFound, requireChapter } from './shared'

/* ---- read_script ---- */

export function readScriptTool(
	options: ReadToolsOptions,
): AgentTool<typeof parameters> {
	const parameters = obj({
		chapterId: str(),
		sceneId: opt(str()),
		cursor: opt(str()),
	})
	return {
		name: 'read_script',
		label: 'read_script',
		description:
			'Read the adapted scene script (NVS) of a chapter: scene list with source coverage, or the lines of one scene when sceneId is given. ' +
			'Returns a revision-bound evidence handle and optional cursor; continue with the same arguments and cursor. ' +
			'Use it to locate the scene covering a source paragraph, to quote exact lines, or before propose_rewrite_scene. ' +
			'Do not use it for the original novel text (use read_source).',
		parameters,
		async execute(_id, { chapterId, sceneId, cursor }) {
			const { project } = options
			const ref = await requireChapter(options, chapterId)
			const chapter = await project.read(projectFiles.chapter(ref))
			if (sceneId === undefined) {
				if (!chapter.sceneIds.length)
					return evidencePage(
						'script',
						[options.workId, chapterId],
						`Chapter ${chapterId} has no script yet; no scenes are recorded.`,
						cursor,
					)
				const scripts = await Promise.all(
					chapter.sceneIds.map(async (id) => ({
						sceneId: id,
						nvs: (await project.readFile(projectFiles.scene(ref, id))).toString(
							'utf8',
						),
					})),
				)
				let scenes: CompiledScene[] = []
				let compileError: string | undefined
				try {
					scenes = compileEditorScript(scripts, {
						assets: [],
						speakers: [],
						customMarks: [],
						paragraphIds: chapter.paragraphIds,
					})
				} catch (error) {
					// A broken chapter script still lists its scenes from the raw files;
					// the compile failure itself is actionable information for the creator.
					compileError = error instanceof Error ? error.message : String(error)
				}
				const lines = scripts.map(({ sceneId: id }, index) => {
					const compiled = scenes[index]
					const title = compiled?.scene.title
					const source = compiled?.scene.source
					const count =
						compiled?.scene.lines.filter((line) => line.type !== 'action')
							.length ?? 0
					return `- ${id} (scene ${index + 1})${title ? ` "${inline(title, 60)}"` : ''}: source ${source?.from ?? '?'}–${source?.to ?? '?'}, ${count} lines`
				})
				return evidencePage(
					'script',
					[options.workId, chapterId],
					[
						`Chapter ${chapterId} scripts (${chapter.sceneIds.length} scenes):`,
						...lines,
						...(compileError
							? [
									`[the chapter script does not compile cleanly: ${inline(compileError, 160)} — scene ranges above may be inaccurate]`,
								]
							: []),
						'Call again with a sceneId to read the scene lines.',
					].join('\n'),
					cursor,
				)
			}
			if (!chapter.sceneIds.includes(sceneId))
				throw notFound('scene', sceneId, chapter.sceneIds)
			const nvs = (
				await project.readFile(projectFiles.scene(ref, sceneId))
			).toString('utf8')
			return evidencePage(
				'script',
				[options.workId, chapterId, sceneId],
				nvs
					.replace(/\r\n?/g, '\n')
					.split('\n')
					.map((line, index) => `${index + 1}: ${line}`)
					.join('\n'),
				cursor,
			)
		},
	}
}
